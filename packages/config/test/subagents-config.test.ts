import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SUBAGENT_CONFIG_DEFAULTS,
  parseSubagentsConfig,
  readSubagentsConfig,
} from '../src/index.js';

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const DEFAULT_SOURCES = {
  maxConcurrent: 'default',
  maxWaitMs: 'default',
  maxOutputPollMs: 'default',
} as const;
const FAILED_SOURCES = {
  maxConcurrent: 'read_failed',
  maxWaitMs: 'read_failed',
  maxOutputPollMs: 'read_failed',
} as const;

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'alran-subagents-config-'));
  roots.push(root);
  return root;
}

async function configFile(content: string): Promise<string> {
  const path = join(await tempDir(), 'config.yaml');
  await writeFile(path, content);
  return path;
}

describe('parseSubagentsConfig', () => {
  it('keeps the historical hardcoded limits as defaults when the section is missing', () => {
    // 8 concurrent child turns, a 10-minute task_wait park and a 30-second
    // task_output poll were constants before this section existed; installs
    // without it must observe exactly the same behaviour.
    expect(SUBAGENT_CONFIG_DEFAULTS).toEqual({
      maxConcurrent: 8,
      maxWaitMs: 600_000,
      maxOutputPollMs: 30_000,
    });
    for (const raw of [
      {},
      { subagents: null },
      { subagents: true },
      { subagents: ['maxConcurrent'] },
    ]) {
      expect(parseSubagentsConfig(raw)).toEqual({
        ...SUBAGENT_CONFIG_DEFAULTS,
        policySource: DEFAULT_SOURCES,
      });
    }
  });

  it('takes explicit integers and marks them explicit', () => {
    expect(
      parseSubagentsConfig({
        subagents: { maxConcurrent: 4, maxWaitMs: 120_000, maxOutputPollMs: 5_000 },
      }),
    ).toEqual({
      maxConcurrent: 4,
      maxWaitMs: 120_000,
      maxOutputPollMs: 5_000,
      policySource: {
        maxConcurrent: 'explicit',
        maxWaitMs: 'explicit',
        maxOutputPollMs: 'explicit',
      },
    });
    // A key that is absent keeps its own default; the others still apply.
    expect(parseSubagentsConfig({ subagents: { maxConcurrent: 2 } })).toMatchObject({
      maxConcurrent: 2,
      maxWaitMs: 600_000,
      policySource: { maxConcurrent: 'explicit', maxWaitMs: 'default' },
    });
  });

  it('clamps out-of-range integers to the documented bounds and says so', () => {
    expect(parseSubagentsConfig({ subagents: { maxConcurrent: 1000 } })).toMatchObject({
      maxConcurrent: 64,
      policySource: { maxConcurrent: 'clamped' },
    });
    expect(parseSubagentsConfig({ subagents: { maxWaitMs: 999_999_999 } })).toMatchObject({
      maxWaitMs: 3_600_000,
      policySource: { maxWaitMs: 'clamped' },
    });
    expect(parseSubagentsConfig({ subagents: { maxOutputPollMs: 1 } })).toMatchObject({
      // The poll floor is 1000 ms: a poll wait under a second is a busy loop.
      maxOutputPollMs: 1_000,
      policySource: { maxOutputPollMs: 'clamped' },
    });
  });

  it('keeps the default for a non-integer value and lists the key as ignored', () => {
    expect(
      parseSubagentsConfig({
        subagents: { maxConcurrent: '4', maxWaitMs: 1.5, maxOutputPollMs: null },
      }),
    ).toEqual({
      ...SUBAGENT_CONFIG_DEFAULTS,
      policySource: DEFAULT_SOURCES,
      ignoredKeys: ['maxConcurrent', 'maxWaitMs', 'maxOutputPollMs'],
    });
  });

  it('falls back to the default when the value is not a positive integer', () => {
    // Zero would deadlock every fan-out forever (no child turn could ever take
    // a slot), and a negative or non-finite wait is meaningless; both are
    // operator mistakes, so the historical default stands instead.
    for (const value of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseSubagentsConfig({ subagents: { maxConcurrent: value } })).toMatchObject({
        maxConcurrent: 8,
        policySource: { maxConcurrent: 'default' },
      });
    }
  });
});

describe('readSubagentsConfig', () => {
  it('returns the defaults as default when config.yaml does not exist', async () => {
    const path = join(await tempDir(), 'config.yaml');

    expect(readSubagentsConfig(path)).toEqual({
      ...SUBAGENT_CONFIG_DEFAULTS,
      policySource: DEFAULT_SOURCES,
      configPath: path,
    });
  });

  it('returns the defaults as default for an empty file', async () => {
    const path = await configFile('');

    expect(readSubagentsConfig(path)).toEqual({
      ...SUBAGENT_CONFIG_DEFAULTS,
      policySource: DEFAULT_SOURCES,
      configPath: path,
    });
  });

  it('reads explicit limits, ignoring YAML words that are not integers', async () => {
    const path = await configFile(
      [
        'defaultModel: provider/model',
        'subagents:',
        '  maxConcurrent: 3',
        '  maxWaitMs: soon',
        '',
      ].join('\n'),
    );

    expect(readSubagentsConfig(path)).toEqual({
      maxConcurrent: 3,
      maxWaitMs: 600_000,
      maxOutputPollMs: 30_000,
      policySource: {
        maxConcurrent: 'explicit',
        maxWaitMs: 'default',
        maxOutputPollMs: 'default',
      },
      ignoredKeys: ['maxWaitMs'],
      configPath: path,
    });
  });

  it('falls back to the defaults when the file cannot be parsed, without leaking its content', async () => {
    const path = await configFile('subagents: [unclosed\n');

    const read = readSubagentsConfig(path);
    expect(read).toMatchObject({
      ...SUBAGENT_CONFIG_DEFAULTS,
      policySource: FAILED_SOURCES,
      configPath: path,
    });
    expect(read.failure?.reason).toBe('yaml_error');
    expect(JSON.stringify(read)).not.toContain('unclosed');
  });

  it('re-reads the file on every call so a hand edit takes effect without a restart', async () => {
    const path = await configFile('subagents:\n  maxConcurrent: 8\n');
    expect(readSubagentsConfig(path).maxConcurrent).toBe(8);

    await writeFile(path, 'subagents:\n  maxConcurrent: 2\n');
    expect(readSubagentsConfig(path).maxConcurrent).toBe(2);
  });
});
