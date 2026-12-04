import type { AssistantMessage } from '@earendil-works/pi-ai';
import { GOAL_VERIFIER_READONLY_PROFILE } from '@alran/config';
import type { PiBeforeToolCallHook } from '@alran/agent-core/pi-turn-runner';
import type { AgentExtension } from '@alran/agent-runtime';
import type { VerificationHostContext } from '@alran/goal';

import { summarizeCommittedPiGoalUsage } from '../../service/session-system/index.js';
import { renderGoalVerifierReminder } from './goal-verifier-reminder.js';

/**
 * The only tools the builtin `verifier` role holds that a Goal verifier child
 * must not have. Everything else it could reach — write, edit, todowrite, the
 * whole `task*` family, memory, computer use — is already gone by the time a
 * call reaches this guard: the role asset grants five tools and the canonical
 * read-only ceiling subtracts the rest.
 */
const GOAL_VERIFIER_DENIED_TOOLS = new Set(['bash', 'task_stop', 'web_fetch', 'web_search']);

/**
 * How many blocked network calls a run may spend on finding out it is offline. The reminder does
 * not tell every model up front, and a Goal is about the local workspace, which `read`, `grep`
 * and `bash` can still answer. Past this the child is looping, not detouring.
 */
const GOAL_VERIFIER_DENIED_CALL_ALLOWANCE = 2;

/** Structurally mirrors the v1 delegation runner's registry contract. */
export interface GoalVerifierChildRunIssue {
  readonly code: 'route_unavailable' | 'capability_violation' | 'child_budget_exhausted';
  readonly message: string;
}

/** Execution facts a settled child run reports back. Observation only. */
export interface GoalVerifierChildRunOutcome {
  readonly childTurns: number;
  readonly tokens: number;
  readonly usageIncomplete: boolean;
  readonly issue?: GoalVerifierChildRunIssue;
}

export interface GoalVerifierChildRunState {
  readonly runId: string;
  readonly maxTurns?: number;
  readonly maxTokens?: number;
  readonly workerRouteProvider: string;
  readonly hostContext: VerificationHostContext;
  childTurns: number;
  tokens: number;
  usageIncomplete: boolean;
  /** Calls to a denied tool so far; only the ones past the allowance end the run. */
  deniedToolCalls: number;
  issue?: GoalVerifierChildRunIssue;
}

/**
 * Per-run counter for the Goal verifier child, and nothing more.
 *
 * The child runs on the ordinary delegation path under the builtin `verifier`
 * role, so this holds no authority: a Turn that claims a run id gains a
 * reminder, a two-tool denylist, and a hard turn/token ceiling — all of them
 * restrictions. There is nothing here worth forging.
 *
 * The ceiling still has to live somewhere: `pi-turn-runner` has no generic
 * iteration limit, so `beforeLlm` below is the only thing standing between a
 * looping child and the provider's context window.
 */
export class GoalVerifierChildCoordinator {
  private readonly runs = new Map<string, GoalVerifierChildRunState>();

  register(input: {
    readonly runId: string;
    readonly maxTurns?: number;
    readonly maxTokens?: number;
    readonly workerRouteProvider: string;
    readonly hostContext: VerificationHostContext;
  }): void {
    this.runs.set(input.runId, {
      ...input,
      childTurns: 0,
      tokens: 0,
      usageIncomplete: false,
      deniedToolCalls: 0,
    });
  }

  reminder(runId: string): string | undefined {
    const hostContext = this.runs.get(runId)?.hostContext;
    return hostContext ? renderGoalVerifierReminder(hostContext) : undefined;
  }

  release(runId: string): GoalVerifierChildRunOutcome | undefined {
    const state = this.runs.get(runId);
    this.runs.delete(runId);
    if (!state) return undefined;
    return {
      childTurns: state.childTurns,
      tokens: state.tokens,
      usageIncomplete: state.usageIncomplete,
      ...(state.issue ? { issue: state.issue } : {}),
    };
  }

  /**
   * Host-clamped output cap for one provider request of this child run.
   *
   * `beforeLlm` / `afterLlm` can only compare what the child has already spent,
   * so a single response is free to blow past the run's cap before anything
   * notices. Binding the same clamp to each request is what makes that
   * impossible. An unknown run reports no cap; `beforeLlm` already aborts it
   * before a request is ever made.
   */
  outputTokenCap(runId: string): number | undefined {
    return this.runs.get(runId)?.maxTokens;
  }

  beforeLlm(
    runId: string,
    resolvedProvider: string | undefined,
  ): { readonly type: 'abort'; readonly reason: string } | undefined {
    const state = this.runs.get(runId);
    if (!state) {
      return { type: 'abort', reason: 'Goal verifier child run is no longer active.' };
    }
    if (state.issue) return { type: 'abort', reason: state.issue.message };
    if (!resolvedProvider || resolvedProvider !== state.workerRouteProvider) {
      const message = 'Goal verifier child resolved outside the settled worker data route.';
      this.latchIssue(state, { code: 'route_unavailable', message });
      return { type: 'abort', reason: message };
    }
    const turnsExceeded = state.maxTurns !== undefined && state.childTurns >= state.maxTurns;
    const tokensExceeded = state.maxTokens !== undefined && state.tokens >= state.maxTokens;
    if (turnsExceeded || tokensExceeded) {
      const message = 'Goal verifier child exceeded its host-owned execution cap.';
      this.latchIssue(state, { code: 'child_budget_exhausted', message });
      return { type: 'abort', reason: message };
    }
    state.childTurns += 1;
    return undefined;
  }

  afterLlm(
    runId: string,
    message: AssistantMessage,
  ): { readonly type: 'fail'; readonly reason: string } | undefined {
    const state = this.runs.get(runId);
    if (!state) return { type: 'fail', reason: 'Goal verifier child run is no longer active.' };
    const usage = summarizeCommittedPiGoalUsage([message]);
    state.tokens += usage.tokens;
    // An unusable usage sample is now only an observation gap: nothing is
    // charged to the Goal, so it no longer has to stop the run.
    state.usageIncomplete ||= usage.incomplete;
    if (state.maxTokens !== undefined && state.tokens > state.maxTokens) {
      this.latchIssue(state, {
        code: 'child_budget_exhausted',
        message: 'Goal verifier child exceeded its host-owned token cap.',
      });
    }
    return state.issue ? { type: 'fail', reason: state.issue.message } : undefined;
  }

  beforeTool(
    runId: string,
    toolContext: Parameters<PiBeforeToolCallHook>[0],
  ): { readonly block: true; readonly reason: string } | undefined {
    const state = this.runs.get(runId);
    if (!state) {
      return {
        block: true,
        reason: 'GOAL_VERIFIER_CAPABILITY_VIOLATION: child run is no longer active.',
      };
    }
    const toolName = toolContext.toolCall.name;
    if (!GOAL_VERIFIER_DENIED_TOOLS.has(toolName)) return undefined;
    const reason = `GOAL_VERIFIER_CAPABILITY_VIOLATION: readonly Goal verification blocked tool "${toolName}".`;
    state.deniedToolCalls += 1;
    if (state.deniedToolCalls > GOAL_VERIFIER_DENIED_CALL_ALLOWANCE) {
      // Latched, not aborted here: the blocked result goes back to the model and
      // the next `beforeLlm` stops the run on the latched issue.
      this.latchIssue(state, { code: 'capability_violation', message: reason });
      return { block: true, reason };
    }
    // Within the allowance the call is blocked but the run goes on: the model is told
    // what to do instead and gets its next turn.
    return {
      block: true,
      reason: `${reason} This run is offline. Check the objective with read, grep or bash on the workspace; if the evidence cannot be reached that way, give a PARTIAL verdict.`,
    };
  }

  private latchIssue(state: GoalVerifierChildRunState, issue: GoalVerifierChildRunIssue): void {
    state.issue ??= issue;
  }
}

/**
 * Reads the per-request output cap the Goal verifier child must obey.
 *
 * Structurally satisfies the AgentHost's `LocalTurnOutputTokenCapResolver`; the
 * Goal side owns the value and the host owns where it is bound.
 */
export interface GoalVerifierOutputTokenCapResolver {
  resolveOutputTokenCap(input: {
    readonly turnIntent?: {
      readonly kind?: string;
      readonly attributes?: Readonly<Record<string, string>>;
    };
  }): number | undefined;
}

export function createGoalVerifierOutputTokenCapResolver(
  coordinator: GoalVerifierChildCoordinator,
): GoalVerifierOutputTokenCapResolver {
  return {
    resolveOutputTokenCap({ turnIntent }) {
      const runId = goalVerifierRunId(turnIntent);
      return runId ? coordinator.outputTokenCap(runId) : undefined;
    },
  };
}

export function createGoalVerifierChildExtension(
  coordinator: GoalVerifierChildCoordinator,
): AgentExtension {
  return {
    id: 'local-goal-verifier-readonly',
    description: 'Adds the Goal verification contract and execution caps to a verifier child.',
    init(pi) {
      pi.registerReminderProvider({
        name: 'goal-verifier-contract',
        compute: (ctx) => {
          const runId = goalVerifierRunId(ctx.turnIntent);
          const content = runId ? coordinator.reminder(runId) : undefined;
          return content ? { content, priority: 1_000 } : null;
        },
      });
      pi.on('before_llm_call', (input, turn) => {
        const runId = goalVerifierRunId(turn.turnIntent);
        return runId ? coordinator.beforeLlm(runId, input.model.provider) : undefined;
      });
      pi.on('after_llm_call', (input, turn) => {
        const runId = goalVerifierRunId(turn.turnIntent);
        return runId ? coordinator.afterLlm(runId, input.message) : undefined;
      });
      pi.on('before_tool_call', (input, _signal, turn) => {
        const runId = goalVerifierRunId(turn.turnIntent);
        return runId ? coordinator.beforeTool(runId, input) : undefined;
      });
    },
  };
}

function goalVerifierRunId(
  intent:
    | { readonly kind?: string; readonly attributes?: Readonly<Record<string, string>> }
    | undefined,
): string | undefined {
  if (
    intent?.kind !== 'goal-verifier' ||
    intent.attributes?.profile !== GOAL_VERIFIER_READONLY_PROFILE
  ) {
    return undefined;
  }
  return intent.attributes.runId?.trim() || undefined;
}
