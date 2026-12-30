import type { AgentTool, AgentToolCall } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import {
  admitToolCall,
  announceToolCall,
  concludeToolCall,
  errorResult,
  runToolCall,
  toolResultMessage,
  type FinishedToolCall,
  type ToolCallScope,
} from './tool-call.js';
import type { RepeatedResults } from './repeated-results.js';
import type { StuckHints } from './stuck-hints.js';

/**
 * Runs the tool calls of one response.
 *
 * The calls start in the order in which the model wrote them. A call that only reads may run
 * next to other calls that only read; every other call waits until all earlier ones are done, and
 * later ones wait for it. So the model can put "read three files", or "edit, then run the tests",
 * into one response: the result is always the one of running the calls one after another.
 *
 * Results enter the history in the order of the calls, each as soon as all before it are there.
 */

/** An engine tool can decide per call whether that call only reads. */
export type EngineTool = AgentTool<any> & {
  readonly readsOnly?: (args: unknown) => boolean;
};

/** Enough for a wide look around, without starting dozens of processes at once. */
export const MAX_CALLS_AT_ONCE = 8;

export interface ToolBatchOutcome {
  readonly messages: ToolResultMessage[];
  /** The agent must not ask the model again. */
  readonly terminate: boolean;
}

export async function runToolBatch(
  scope: ToolCallScope,
  toolCalls: readonly AgentToolCall[],
  reviewers: { readonly hints?: StuckHints; readonly repeated?: RepeatedResults } = {},
): Promise<ToolBatchOutcome> {
  const finished: (FinishedToolCall | undefined)[] = toolCalls.map(() => undefined);
  const messages: ToolResultMessage[] = [];
  const running = new Set<Promise<void>>();
  let delivery: Promise<void> = Promise.resolve();
  let failure: { readonly error: unknown } | undefined;
  let stopped = false;

  const fail = (error: unknown): void => {
    failure ??= { error };
  };

  const deliverInOrder = async (): Promise<void> => {
    for (let next = finished[messages.length]; next; next = finished[messages.length]) {
      const message = toolResultMessage(next);
      messages.push(message);
      await scope.emit({ type: 'message_start', message });
      await scope.emit({ type: 'message_end', message });
    }
  };

  const finish = async (index: number, outcome: FinishedToolCall): Promise<void> => {
    const readsOnly = isReadOnlyCall(scope.context.tools, outcome.toolCall);
    let call = reviewers.hints?.review(outcome, readsOnly) ?? outcome;
    // Results of this very response count as earlier ones too, once they are in the history.
    if (readsOnly && reviewers.repeated) {
      call = reviewers.repeated.review(call, [...(scope.context.messages ?? []), ...messages]);
    }
    if (call.terminateAgent === true) stopped = true;
    await concludeToolCall(scope, call);
    finished[index] = call;
    delivery = delivery.then(deliverInOrder);
    await delivery;
  };

  const idle = async (): Promise<void> => {
    await Promise.all(running);
  };

  let previousReadsOnly = true;
  for (const [index, toolCall] of toolCalls.entries()) {
    const readsOnly = isReadOnlyCall(scope.context.tools, toolCall);
    if (!readsOnly || !previousReadsOnly) await idle();
    else if (running.size >= MAX_CALLS_AT_ONCE) await Promise.race(running);
    previousReadsOnly = readsOnly;
    if (failure) break;

    try {
      await announceToolCall(scope, toolCall);
      const skipped = skipReason(stopped, scope.signal);
      if (skipped) {
        await idle();
        await finish(index, { toolCall, result: errorResult(skipped), isError: true });
        continue;
      }
      const admission = await admitToolCall(scope, toolCall);
      if ('finished' in admission) {
        await finish(index, admission.finished);
        continue;
      }
      const task: Promise<void> = runToolCall(scope, admission.admitted)
        .then((call) => finish(index, call))
        .catch(fail)
        .finally(() => running.delete(task));
      running.add(task);
    } catch (error) {
      fail(error);
      break;
    }
  }

  // Also after a failed delivery: no tool may still be at work when the run ends.
  await idle();
  if (failure) throw failure.error;

  const all = finished.filter((call): call is FinishedToolCall => call !== undefined);
  return {
    messages,
    terminate:
      all.some((call) => call.terminateAgent === true) ||
      (all.length > 0 && all.every((call) => call.result.terminate === true)),
  };
}

export function isReadOnlyCall(
  tools: readonly EngineTool[] | undefined,
  toolCall: AgentToolCall,
): boolean {
  const tool = tools?.find((candidate) => candidate.name === toolCall.name);
  // An unknown tool runs nothing, so nothing has to wait for it.
  if (!tool || tool.executionMode === 'parallel') return true;
  try {
    return tool.readsOnly?.(toolCall.arguments) === true;
  } catch {
    return false;
  }
}

function skipReason(stopped: boolean, signal: AbortSignal | undefined): string | undefined {
  if (stopped) return 'Tool execution skipped because the agent was stopped by a hook';
  if (signal?.aborted) return 'Tool execution skipped because the operation was aborted';
  return undefined;
}
