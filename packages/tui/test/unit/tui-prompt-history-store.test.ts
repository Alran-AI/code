import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  appendPromptHistory,
  readPromptHistory,
} from '../../src/tui/features/history/prompt-history-store.js';

describe('prompt history across runs', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'prompt-history-'));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('gives the next run what this one sent, newest last and without repeats', () => {
    appendPromptHistory(dataDir, 'fix the build');
    appendPromptHistory(dataDir, 'run the tests');
    appendPromptHistory(dataDir, '  fix the build ');
    appendPromptHistory(dataDir, '   ');
    expect(readPromptHistory(dataDir)).toEqual(['run the tests', 'fix the build']);
  });

  it.skipIf(process.platform === 'win32')('is readable by its owner only', () => {
    appendPromptHistory(dataDir, 'hello');
    expect(statSync(path.join(dataDir, 'tui', 'prompt-history.json')).mode & 0o777).toBe(0o600);
  });

  it('keeps the latest hundred', () => {
    for (let index = 0; index < 130; index += 1) appendPromptHistory(dataDir, `p${index}`);
    const entries = readPromptHistory(dataDir);
    expect(entries).toHaveLength(100);
    expect(entries.at(-1)).toBe('p129');
  });

  it('starts empty on a missing or damaged file', () => {
    expect(readPromptHistory(dataDir)).toEqual([]);
    mkdirSync(path.join(dataDir, 'tui'));
    writeFileSync(path.join(dataDir, 'tui', 'prompt-history.json'), '{not json');
    expect(readPromptHistory(dataDir)).toEqual([]);
  });
});
