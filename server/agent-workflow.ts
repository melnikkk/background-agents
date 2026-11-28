import { inngest } from './inngest';
import {
  getAgentState,
  getProposal,
  getRun,
  isGoalSatisfied,
  proposeAction,
  recordDecision,
  recordToolAction,
  setIteration,
  setRun,
  staleProposal,
} from './agent-data';
import { chooseAction, writeReport } from './agent-brain';
import { randomUUID } from 'node:crypto';
import { checkoutServiceUrl } from './observe';
import { ActionName } from '../shared/types';
import { logAgentActivity } from './agent-log';
import { ACTION_TO_POLICY_MAP } from './tool-policy';

async function executeAction(
  environmentId: string,
  runId: string,
  actionId: string,
  name: ActionName,
  expectedVersion?: number,
) {
  const input = expectedVersion === undefined ? {} : { expectedVersion };

  await logAgentActivity(environmentId, runId, 'act', `Calling ${name}`, {
    actionId,
    input,
  });

  try {
    const response = await fetch(`${checkoutServiceUrl}/operations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        actionId,
        name,
        ...input,
      }),
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(String(result.error ?? response.status));
    }

    if (result.stale !== true) {
      await recordToolAction(environmentId, runId, actionId, name, input, result);
    }

    return result;
  } catch (error) {
    await logAgentActivity(environmentId, runId, 'act', `Error calling ${name}`, {
      actionId,
      error: String(error),
    });
    throw error;
  }
}

const TERMINAL_STATUSES = ['completed', 'failed', 'escalated', 'cancelled', 'superseded'];

export const incidentAgent = inngest.createFunction(
  { id: 'incident-agent', name: 'Checkout incident agent', triggers: { event: 'incident/opened' } },
  async ({ event, step }) => {
    const { environmentId, runId, instanceId } = event.data;

    const run = await getRun(runId);

    if (run.instanceId !== instanceId || TERMINAL_STATUSES.includes(run.status)) {
      return;
    }

    for (let cycle = 1; cycle <= 24; cycle++) {
      const currentRun = await getRun(runId);

      if (TERMINAL_STATUSES.includes(currentRun.status)) {
        return;
      }

      const state = await step.run(`observe-state-${cycle}`, () =>
        getAgentState(environmentId, runId),
      );

      if (isGoalSatisfied(state, run.goalCondition)) {
        const report = await step.run(`write-report-${cycle}`, () => writeReport(run.goal, state));

        await step.run(`complete-run-${cycle}`, () => setRun(runId, 'completed', null, report));

        return { report };
      }

      const decision = await step.run(`choose-action-${cycle}`, () =>
        chooseAction(run.goal, state),
      );

      await step.run(`set-iteration-${cycle}`, () => setIteration(runId, cycle));
      await step.run(`record-decision-${cycle}`, () =>
        recordDecision(environmentId, runId, cycle, decision.action, decision.reason),
      );

      if (['wait', 'complete', 'request_help'].includes(decision.action) && run.goalCondition) {
        if (decision.action === 'complete') {
          await step.run(`reject-completion-${cycle}`, () => {
            logAgentActivity(
              environmentId,
              runId,
              'human',
              'Completion rejected due to unsatisfied goal condition',
            );
          });
        }

        if (decision.action === 'request_help') {
          await step.run(`defer-help-${cycle}`, () =>
            logAgentActivity(
              environmentId,
              runId,
              'human',
              'Help request deferred due to unsatisfied goal condition',
              { question: decision.detail },
            ),
          );
        }

        await step.run(`wait-status-${cycle}`, () => {
          return setRun(
            runId,
            'waiting',
            decision.action === 'request_help'
              ? 'Help is not created yet'
              : decision.action === 'wait'
                ? decision.reason
                : 'Recovery is not added yet',
          );
        });

        let check = 0;
        while (true) {
          const latest = await step.run(`read-event-sequence-${cycle}-${check}`, () =>
            getRun(runId),
          );

          if (TERMINAL_STATUSES.includes(latest.status)) {
            return;
          }

          if (latest.eventSequence > state.eventSequence) {
            break;
          }

          check++;

          await step.waitForEvent(`wait-for-service-${cycle}-${check}`, {
            event: 'incident/updated',
            if: `async.data.runId === "${runId}"`,
            timeout: '10s',
          });
        }

        continue;
      }

      if (decision.action === 'complete') {
        const report = await step.run(`write-report-${cycle}`, () => writeReport(run.goal, state));

        await step.run(`complete-run-${cycle}`, () => setRun(runId, 'completed', null, report));

        return { report };
      }

      if (decision.action === 'request_help') {
        await step.run(`help-unavailable-${cycle}`, () =>
          setRun(runId, 'escalated', 'Human help is not created yet'),
        );

        return;
      }

      const actionId = await step.run(`action-id-${cycle}`, () => `${runId}:${randomUUID()}`);
      const policy = ACTION_TO_POLICY_MAP[decision.action];

      if (policy === 'approval') {
        const input = { expectedVersion: state.world.version };
        const proposalId = await step.run(`propose-action-${cycle}`, async () => {
          const proposal = await proposeAction(
            environmentId,
            runId,
            actionId,
            decision.action,
            input,
          );

          return proposal.id;
        });

        let proposal = await step.run(`read-human-${cycle}`, async () => getProposal(proposalId));

        let check = 0;
        while (proposal.status === 'pending') {
          check++;

          await step.waitForEvent(`wait-for-human-${cycle}`, {
            event: 'agent/approval.decided',
            if: `async.data.proposalId == "${proposalId}"`,
            timeout: '10s',
          });

          proposal = await step.run(`reconcile-human-${cycle}-${check}`, async () =>
            getProposal(proposalId),
          );
        }

        if (proposal.status !== 'approved') {
          await step.run(`stop-after-human-${cycle}`, () =>
            setRun(runId, 'escalated', 'Action rejected by human approver'),
          );

          return;
        }

        // IDEA-1: probably we could check if the world state has changed since the proposal was made, and if so, clear the stale proposal
        const fresh = await step.run(`recheck-approved-state-${cycle}`, () =>
          getAgentState(environmentId, runId),
        );

        if (fresh.world.version !== input.expectedVersion) {
          // IDEA-1: do it on every state change, not just after human approval
          await step.run(`invalidate-approval-${cycle}`, () => staleProposal(proposalId));

          continue;
        }
      }

      const result = await step.run(`execute-action-${cycle}`, () =>
        executeAction(
          environmentId,
          runId,
          actionId,
          decision.action,
          policy === 'read' ? undefined : state.world.version,
        ),
      );

      if (result.stale === true) {
        await step.run(`stale-action-${cycle}`, () =>
          logAgentActivity(
            environmentId,
            runId,
            'act',
            'Action rejected due to stale world version',
            result,
          ),
        );

        continue;
      }
    }

    await step.run('decision-limit-reached', () =>
      setRun(runId, 'escalated', 'Decision limit reached'),
    );
  },
);
