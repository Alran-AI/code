import type { AgentToolCall } from '@earendil-works/pi-agent-core';
import type { FinishedToolCall } from './tool-call.js';

/**
 * Tells the model when it goes in circles.
 *
 * A strong model hardly ever needs this and pays nothing for it. A weaker one repeats a call that
 * cannot succeed until its budget is gone. A rule in the system prompt would cost every request
 * and is forgotten by then; a sentence in the result comes at the moment it is needed.
 *
 * It only ever adds text to a result. It never blocks a call: the model may have a reason.
 */
export class StuckHints {
  /** What each call returned last, and how often in a row, since something was changed. */
  private readonly repeats = new Map<string, { readonly outcome: string; readonly times: number }>();
  private failing: { readonly toolName: string; readonly times: number } | undefined;

  /** `readsOnly` says that the call changed nothing, so that repeating others is still pointless. */
  review(finished: FinishedToolCall, readsOnly: boolean): FinishedToolCall {
    if (finished.failure?.kind === 'cancelled' || finished.failure?.kind === 'blocked') {
      return finished;
    }
    const { toolCall, isError } = finished;
    const key = callKey(toolCall);
    const outcome = outcomeOf(finished);
    const before = this.repeats.get(key);
    const times = before?.outcome === outcome ? before.times + 1 : 1;
    if (!readsOnly && !isError && times === 1) this.repeats.clear();
    this.repeats.set(key, { outcome, times });

    const failures = !isError
      ? 0
      : this.failing?.toolName === toolCall.name
        ? this.failing.times + 1
        : 1;
    this.failing = failures === 0 ? undefined : { toolName: toolCall.name, times: failures };

    if (isDue(times)) {
      return withHint(
        finished,
        `The same call has now given the same result ${times} times. Another repeat will not change it: ` +
          'go on with what you know, change something first, or tell the user what blocks you.',
      );
    }
    if (isDue(failures)) {
      return withHint(
        finished,
        `The last ${failures} calls of ${toolCall.name} failed. Do not try the next variation: ` +
          'look at the current state first, then take another way.',
      );
    }
    return finished;
  }
}

const REPEATS_BEFORE_HINT = 3;

function isDue(times: number): boolean {
  return times > 0 && times % REPEATS_BEFORE_HINT === 0;
}

function withHint(finished: FinishedToolCall, hint: string): FinishedToolCall {
  const { result } = finished;
  return {
    ...finished,
    result: {
      ...result,
      content: [
        ...result.content,
        { type: 'text', text: `<system-reminder>${hint}</system-reminder>` },
      ],
    },
  };
}

/** The label a model writes for the user says nothing about what the call does. */
function callKey({ name, arguments: args }: AgentToolCall): string {
  const { description: _label, ...rest } = args as Record<string, unknown>;
  return `${name} ${JSON.stringify(rest)}`;
}

/** Durations differ in every run of the same tests. */
function outcomeOf({ result, isError }: FinishedToolCall): string {
  const content = result.content.map((block) => (block.type === 'text' ? block.text : block.data));
  return `${isError} ${content.join('\n').replace(/\d+(?:\.\d+)?\s?(?:ms|s|m|min)\b/gu, '#')}`;
}
