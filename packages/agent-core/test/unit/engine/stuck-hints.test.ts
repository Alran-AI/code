import type { AgentTool, AgentToolCall } from '@earendil-works/pi-agent-core';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import {
  explainMissingTool,
  explainRejectedArguments,
} from '../../../src/engine/argument-help.js';
import { StuckHints } from '../../../src/engine/stuck-hints.js';
import type { FinishedToolCall } from '../../../src/engine/tool-call.js';

function finished(
  name: string,
  args: Record<string, unknown>,
  text: string,
  isError = false,
): FinishedToolCall {
  const toolCall: AgentToolCall = { type: 'toolCall', id: '1', name, arguments: args };
  return { toolCall, isError, result: { content: [{ type: 'text', text }], details: {} } };
}

const hinted = (call: FinishedToolCall) => call.result.content.length > 1;

describe('stuck hints', () => {
  it('speaks up at the third identical call, and only adds to the result', () => {
    const hints = new StuckHints();
    const call = () => finished('grep', { pattern: 'x' }, 'No matches found');
    expect(hinted(hints.review(call(), true))).toBe(false);
    expect(hinted(hints.review(call(), true))).toBe(false);
    const third = hints.review(call(), true);
    expect(third.result.content).toEqual([
      { type: 'text', text: 'No matches found' },
      { type: 'text', text: expect.stringContaining('same result 3 times') },
    ]);
    expect(hinted(hints.review(call(), true))).toBe(false);
  });

  it('ignores the label and the duration of a command', () => {
    const hints = new StuckHints();
    const run = (description: string, time: string) =>
      hints.review(
        finished('bash', { command: 'npm test', description }, `1 failed in ${time}`, true),
        false,
      );
    run('Run tests', '1.2s');
    run('Run tests again', '980ms');
    expect(hinted(run('Check', '1.1 s'))).toBe(true);
  });

  it('starts over when the result or the project changed', () => {
    const hints = new StuckHints();
    const status = () => hints.review(finished('bash', { command: 'git status' }, 'clean'), true);
    status();
    status();
    hints.review(finished('edit', { file_path: 'a' }, 'ok'), false);
    expect(hinted(status())).toBe(false);
  });

  it('speaks up after three failures of one tool with different arguments', () => {
    const hints = new StuckHints();
    const edit = (old: string) =>
      hints.review(finished('edit', { old_string: old }, `not found: ${old}`, true), false);
    edit('a');
    edit('b');
    expect(edit('c').result.content.at(-1)).toMatchObject({
      text: expect.stringContaining('last 3 calls of edit failed'),
    });
  });

  it('says nothing about a call that the user or a hook refused', () => {
    const hints = new StuckHints();
    const refused = (): FinishedToolCall => ({
      ...finished('bash', { command: 'x' }, 'denied', true),
      failure: { kind: 'blocked', message: 'denied' },
    });
    expect([1, 2, 3].map(() => hinted(hints.review(refused(), false)))).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe('argument help', () => {
  const tool = {
    name: 'read',
    parameters: Type.Object({
      path: Type.String(),
      mode: Type.Optional(Type.Union([Type.Literal('a'), Type.Literal('b')])),
      pages: Type.Optional(Type.Array(Type.Number())),
    }),
  } as unknown as AgentTool;

  it('says what the tool takes, and does not send the arguments back', () => {
    const text = explainRejectedArguments(
      tool,
      'Validation failed for tool "read":\n  - path: Required\n\nReceived arguments:\n{"huge": 1}',
    );
    expect(text).toBe(
      'Validation failed for tool "read":\n  - path: Required\n\n' +
        'read takes: { path: string, mode?: "a" | "b", pages?: number[] }',
    );
  });

  it('names the tools there are', () => {
    expect(explainMissingTool('Read', [tool])).toBe('There is no tool Read. Available: read.');
  });
});
