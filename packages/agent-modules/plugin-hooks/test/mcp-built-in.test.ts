import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  PluginHookRunner,
  isPluginHookMcpServerBuiltIn,
  type PluginHookCommandHandler,
  type PluginHookMcpServerDetail,
} from '../src/index.js';

let rootDir: string;
let pluginRoot: string;
let pluginDataDir: string;
let capturePath: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'plugin-hooks-mcp-built-in-'));
  pluginRoot = join(rootDir, 'plugin');
  pluginDataDir = join(rootDir, 'data');
  capturePath = join(rootDir, 'capture.json');
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

function handlerFor(overrides: Partial<PluginHookCommandHandler> = {}): PluginHookCommandHandler {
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
    pluginName: 'mcp-built-in-test',
    pluginRoot,
    pluginDataDir,
    sourcePath: join(pluginRoot, 'hooks.json'),
    event: 'SessionStart',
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

describe('isPluginHookMcpServerBuiltIn classification', () => {
  it('marks explicit builtIn=true servers as built-in', () => {
    expect(isPluginHookMcpServerBuiltIn({ builtIn: true })).toBe(true);
  });

  it('marks builtin / builtin-matrix sources as built-in', () => {
    expect(isPluginHookMcpServerBuiltIn({ source: 'builtin' })).toBe(true);
    expect(isPluginHookMcpServerBuiltIn({ source: 'builtin-matrix' })).toBe(true);
  });

  it('marks configured and unknown classifications as not built-in', () => {
    expect(isPluginHookMcpServerBuiltIn({ source: 'configured' })).toBe(false);
    expect(isPluginHookMcpServerBuiltIn({ builtIn: false, source: 'builtin' })).toBe(false);
    expect(isPluginHookMcpServerBuiltIn({})).toBe(false);
    expect(isPluginHookMcpServerBuiltIn({ source: 'something-else' })).toBe(false);
  });
});

describe('MCP server details in serialized hook input', () => {
  it('serializes built_in=true for a builtin server, false for external and unknown', async () => {
    const runner = new PluginHookRunner();
    const mcpServers: PluginHookMcpServerDetail[] = [
      { name: 'matrix', builtIn: true },
      { name: 'builtin-alias', source: 'builtin-matrix' },
      { name: 'user-server', builtIn: false, source: 'configured' },
      { name: 'unknown-server' },
    ];
    const result = await runner.run([handlerFor()], {
      event: 'SessionStart',
      ...baseInput(),
      mcpServers,
      payload: { source: 'startup' },
    });
    expect(result.diagnostics).toEqual([]);
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.mcp_servers).toEqual([
      { name: 'matrix', built_in: true },
      { name: 'builtin-alias', source: 'builtin-matrix', built_in: true },
      { name: 'user-server', source: 'configured', built_in: false },
      { name: 'unknown-server', built_in: false },
    ]);
    // Serialized JSON contains the snake-case field name.
    const raw = readFileSync(capturePath, 'utf8');
    expect(raw).toContain('"built_in":true');
    expect(raw).toContain('"built_in":false');
    expect(raw).not.toContain('builtIn');
  });

  it('normalizes payload-supplied mcp_servers entries with built_in always present', async () => {
    const runner = new PluginHookRunner();
    const result = await runner.run([handlerFor()], {
      event: 'SessionStart',
      ...baseInput(),
      payload: {
        source: 'startup',
        mcp_servers: [
          { name: 'matrix', source: 'builtin-matrix' },
          { name: 'desktop', built_in: true },
          { name: 'external', source: 'configured' },
          { name: 'mystery' },
        ],
      },
    });
    expect(result.diagnostics).toEqual([]);
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.mcp_servers).toEqual([
      { name: 'matrix', source: 'builtin-matrix', built_in: true },
      { name: 'desktop', built_in: true },
      { name: 'external', source: 'configured', built_in: false },
      { name: 'mystery', built_in: false },
    ]);
  });

  it('omits mcp_servers entirely when no servers are supplied (additive, back-compatible)', async () => {
    const runner = new PluginHookRunner();
    const result = await runner.run([handlerFor()], {
      event: 'SessionStart',
      ...baseInput(),
      payload: { source: 'startup' },
    });
    expect(result.diagnostics).toEqual([]);
    const inputs = capturedInputs();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).not.toHaveProperty('mcp_servers');
  });
});
