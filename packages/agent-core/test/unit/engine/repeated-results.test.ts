import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { describe, expect, it } from 'vitest';
import { RepeatedResults } from '../../../src/engine/repeated-results.js';

const long = Array.from({ length: 100 }, (_, index) => `${index}\tsome line of a file`).join('\n');
const result = (text: string, toolName = 'read', isError = false) =>
  ({ role: 'toolResult', toolCallId: '1', toolName, content: [{ type: 'text', text }], isError, timestamp: 0 }) as AgentMessage;
const call = (text: string, name = 'read', isError = false) =>
  ({ toolCall: { type: 'toolCall', id: '2', name, arguments: {} }, result: { content: [{ type: 'text', text }], details: { kept: true } }, isError }) as never;
const shown = (finished: { result: { content: readonly unknown[] } }) =>
  (finished.result.content[0] as { text: string }).text;

describe('repeated results', () => {
  it('points to the same text that is still in the conversation', () => {
    const reviewed = new RepeatedResults().review(call(long), [result(long), result('other')]);
    expect(shown(reviewed)).toMatch(/exactly the same 100 lines as your earlier read call above/u);
    expect(reviewed.result.details).toEqual({ kept: true });
  });

  it('gives the text in full to whoever asks again, and points again after that', () => {
    const repeated = new RepeatedResults();
    const history = [result(long)];
    expect(shown(repeated.review(call(long), history))).not.toBe(long);
    expect(shown(repeated.review(call(long), history))).toBe(long);
    expect(shown(repeated.review(call(long), history))).not.toBe(long);
  });

  it.each([
    ['it changed', call(`${long}!`), [result(long)]],
    ['it is no longer in the conversation', call(long), []],
    ['it is far back', call(long), [result(long), result('x'.repeat(70_000))]],
    ['it is short', call('short'), [result('short')]],
    ['it came from another tool', call(long, 'grep'), [result(long)]],
    ['it is an error', call(long, 'read', true), [result(long, 'read', true)]],
  ])('gives the text in full when %s', (_name, finished, history) => {
    expect(new RepeatedResults().review(finished, history)).toBe(finished);
  });
});
