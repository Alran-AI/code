import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  PluginHookCoordinator,
  PluginHookRunner,
  type PluginHookCommandHandler,
} from '../src/index.js';

let rootDir: string;
let pluginRoot: string;
let pluginDataDir: string;
let capturePath: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'plugin-hooks-stop-message-'));
  pluginRoot = join(rootDir, 'plugin');
  pluginDataDir = join(rootDir, 'data');
  capturePath = join(rootDir, 'capture.json');
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

/** Node command that appends stdin JSON to the capture file. */
function handlerFor(event: PluginHookCommandHandler['event']): PluginHookCommandHandler {
  const script = [
    `const fs = require('fs');`,
    `let data = '';`,
    `process.stdin.on('data', (chunk) => { data += chunk; });`,
    `process.stdin.on('end', () => {`,
    `  fs.appendFileSync(${JSON.stringify(capturePath)}, data + '\\n');`,
    `});`,
  ].join('\n');
  return {
    kind: 'command',
    sourceFormat: 'CLAUDE',
    pluginName: 'stop-message-test',
    pluginRoot,
    pluginDataDir,
    sourcePath: join(pluginRoot, 'hooks.json'),
    event,
    command: process.execPath,
    args: ['-e', script],
    timeoutMs: 5_000,
    declarationOrder: 0,
  };
}

function capturedInputs(): Record<string, unknown>[] {
  if (!existsSync(capturePath)) return [];
  return readFileSync(capturePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function turnInput(turnId: string) {
  return {
    handlers: [handlerFor('Stop')],
    sessionId: 'session-1',
    turnId,
    cwd: rootDir,
    transcriptPath: join(rootDir, 'transcript.jsonl'),
    permissionMode: 'default',
    model: 'test-model',
  };
}

describe('Stop hook last_assistant_message', () => {
  it('(a) carries the exact current-turn text', async () => {
    const coordinator = new PluginHookCoordinator(new PluginHookRunner());
    await coordinator.finishTurn({ ...turnInput('turn-1'), lastAssistantMessage: 'done' });
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: 'done',
    });
  });

  it('(b) a following textless turn carries null, never the earlier turn text', async () => {
    const coordinator = new PluginHookCoordinator(new PluginHookRunner());
    await coordinator.finishTurn({ ...turnInput('turn-1'), lastAssistantMessage: 'earlier reply' });
    // Tool-only / empty turn: producer could not extract text ('' or undefined).
    await coordinator.finishTurn({ ...turnInput('turn-2'), lastAssistantMessage: '' });
    await coordinator.finishTurn({ ...turnInput('turn-3') });
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(3);
    expect(inputs[0]?.last_assistant_message).toBe('earlier reply');
    expect(inputs[1]).toHaveProperty('last_assistant_message');
    expect(inputs[1]?.last_assistant_message).toBeNull();
    expect(inputs[2]).toHaveProperty('last_assistant_message');
    expect(inputs[2]?.last_assistant_message).toBeNull();
  });

  it('(c) whitespace-only text is normalized to null', async () => {
    const coordinator = new PluginHookCoordinator(new PluginHookRunner());
    await coordinator.finishTurn({ ...turnInput('turn-1'), lastAssistantMessage: '   \n\t ' });
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toHaveProperty('last_assistant_message');
    expect(inputs[0]?.last_assistant_message).toBeNull();
  });

  it('runner dispatches Stop handlers when last_assistant_message is null', async () => {
    const runner = new PluginHookRunner();
    const result = await runner.run([handlerFor('Stop')], {
      event: 'Stop',
      sessionId: 'session-1',
      turnId: 'turn-9',
      cwd: rootDir,
      transcriptPath: join(rootDir, 'transcript.jsonl'),
      permissionMode: 'default',
      model: 'test-model',
      payload: { stop_hook_active: true, last_assistant_message: null },
    });
    expect(result.diagnostics).toEqual([]);
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      hook_event_name: 'Stop',
      stop_hook_active: true,
      last_assistant_message: null,
    });
  });
});
