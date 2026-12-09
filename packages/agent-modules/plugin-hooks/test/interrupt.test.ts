import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  PluginHookCoordinator,
  PLUGIN_HOOK_EVENTS,
  PluginHookRunner,
  parsePluginHookDocuments,
  resolvePluginHookInterruptedBy,
  type PluginHookCommandHandler,
} from '../src/index.js';

let rootDir: string;
let pluginRoot: string;
let pluginDataDir: string;
let capturePath: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'plugin-hooks-interrupt-'));
  pluginRoot = join(rootDir, 'plugin');
  pluginDataDir = join(rootDir, 'data');
  capturePath = join(rootDir, 'capture.json');
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

/** Node command that appends stdin JSON to the capture file and prints `output`. */
function handlerFor(
  event: PluginHookCommandHandler['event'],
  output = '',
  overrides: Partial<PluginHookCommandHandler> = {},
): PluginHookCommandHandler {
  const script = [
    `const fs = require('fs');`,
    `let data = '';`,
    `process.stdin.on('data', (chunk) => { data += chunk; });`,
    `process.stdin.on('end', () => {`,
    `  fs.appendFileSync(${JSON.stringify(capturePath)}, data + '\\n');`,
    output ? `  process.stdout.write(${JSON.stringify(output)});` : ``,
    `});`,
  ].join('\n');
  return {
    kind: 'command',
    sourceFormat: 'CLAUDE',
    pluginName: 'interrupt-test',
    pluginRoot,
    pluginDataDir,
    sourcePath: join(pluginRoot, 'hooks.json'),
    event,
    command: process.execPath,
    args: ['-e', script],
    timeoutMs: 5_000,
    declarationOrder: 0,
    ...overrides,
  };
}

function capturedInputs(): Record<string, unknown>[] {
  if (!existsSync(capturePath)) return [];
  return readFileSync(capturePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function baseInput() {
  return {
    sessionId: 'session-1',
    turnId: 'turn-1',
    cwd: rootDir,
    transcriptPath: join(rootDir, 'transcript.jsonl'),
    permissionMode: 'default',
    model: 'test-model',
  };
}

describe('Interrupt hook event registration', () => {
  it('registers Interrupt in PLUGIN_HOOK_EVENTS', () => {
    expect(PLUGIN_HOOK_EVENTS).toContain('Interrupt');
  });

  it('resolves interruptedBy from the typed field and the payload mirror', () => {
    expect(
      resolvePluginHookInterruptedBy({
        event: 'Interrupt',
        sessionId: 's',
        cwd: rootDir,
        interruptedBy: 'session',
      }),
    ).toBe('session');
    expect(
      resolvePluginHookInterruptedBy({
        event: 'Interrupt',
        sessionId: 's',
        cwd: rootDir,
        payload: { interrupted_by: 'person' },
      }),
    ).toBe('person');
    expect(
      resolvePluginHookInterruptedBy({ event: 'Stop', sessionId: 's', cwd: rootDir }),
    ).toBeUndefined();
  });

  it('parses Claude-format hook configs naming Interrupt', () => {
    const parsed = parsePluginHookDocuments({
      pluginName: 'interrupt-test',
      pluginRoot,
      sourceFormat: 'CLAUDE',
      documents: [
        {
          sourcePath: join(pluginRoot, 'hooks.json'),
          value: {
            hooks: {
              Interrupt: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
            },
          },
        },
      ],
    });
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.handlers).toHaveLength(1);
    expect(parsed.handlers[0]?.event).toBe('Interrupt');
  });
});

describe('Interrupt dispatch via PluginHookRunner', () => {
  it('dispatches Interrupt handlers serialized with hook_event_name and interrupted_by', async () => {
    const runner = new PluginHookRunner();
    const result = await runner.run([handlerFor('Interrupt')], {
      event: 'Interrupt',
      ...baseInput(),
      interruptedBy: 'person',
      payload: { interrupted_by: 'person' },
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.decision.decision).toBe('allow');
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      hook_event_name: 'Interrupt',
      interrupted_by: 'person',
      session_id: 'session-1',
    });
  });

  it('is observational: a blocking Interrupt handler cannot deny or continue the turn', async () => {
    const runner = new PluginHookRunner();
    const result = await runner.run(
      [
        handlerFor(
          'Interrupt',
          JSON.stringify({ decision: 'block', reason: 'nope', continue: false }),
        ),
      ],
      {
        event: 'Interrupt',
        ...baseInput(),
        interruptedBy: 'system',
        payload: { interrupted_by: 'system' },
      },
    );
    expect(result.decision.decision).toBe('allow');
    expect(result.decision.continue).toBeUndefined();
    expect(result.decision.continuePrompt).toBeUndefined();
    expect(result.decision.reason).toBeUndefined();
  });

  it('does not fire Interrupt handlers for a normal Stop', async () => {
    const runner = new PluginHookRunner();
    const result = await runner.run([handlerFor('Interrupt'), handlerFor('Stop')], {
      event: 'Stop',
      ...baseInput(),
      payload: { stop_hook_active: false, last_assistant_message: 'done' },
    });
    expect(result.diagnostics).toEqual([]);
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.hook_event_name).toBe('Stop');
  });
});

describe('Interrupt dispatch via PluginHookCoordinator', () => {
  it('fires Interrupt exactly once per turn and never on finishTurn (Stop)', async () => {
    const coordinator = new PluginHookCoordinator(new PluginHookRunner());
    const handlers = [handlerFor('Interrupt'), handlerFor('Stop')];
    const turnInput = {
      handlers,
      sessionId: 'session-1',
      turnId: 'turn-1',
      cwd: rootDir,
      transcriptPath: baseInput().transcriptPath,
      permissionMode: 'default',
      model: 'test-model',
    };

    await coordinator.interruptTurn({ ...turnInput, interruptedBy: 'session' });
    await coordinator.interruptTurn({ ...turnInput, interruptedBy: 'session' });
    await coordinator.finishTurn({ ...turnInput });

    const inputs = capturedInputs();
    expect(inputs.map((input) => input.hook_event_name)).toEqual(['Interrupt', 'Stop']);
    expect(inputs[0]).toMatchObject({ interrupted_by: 'session' });
    expect(inputs[1]).not.toHaveProperty('interrupted_by');
  });
});
