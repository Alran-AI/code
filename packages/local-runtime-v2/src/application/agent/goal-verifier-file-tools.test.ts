import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { executeVerifierFileTool } from './goal-evaluator-verifier.js';

describe('Goal evaluator workspace file tools', () => {
  let temporaryRoot: string;
  let workspaceRoot: string;
  let outsideFile: string;

  beforeEach(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'goal-verifier-tools-'));
    workspaceRoot = path.join(temporaryRoot, 'workspace');
    outsideFile = path.join(temporaryRoot, 'outside.txt');
    await mkdir(path.join(workspaceRoot, 'src'), { recursive: true });
    await writeFile(path.join(workspaceRoot, 'src', 'index.ts'), 'export const answer = 42;\n');
    await writeFile(outsideFile, 'outside workspace data');
  });

  afterEach(async () => {
    await rm(temporaryRoot, { recursive: true, force: true });
  });

  it('reads a file relative to the settled Session workspace', async () => {
    const result = await executeVerifierFileTool('read_file', { path: 'src/index.ts' }, workspaceRoot);

    expect(result.isError).toBe(false);
    expect(result.content).toContain('export const answer = 42;');
  });

  it('rejects parent traversal, POSIX absolute paths, and Windows absolute paths', async () => {
    const traversal = await executeVerifierFileTool('read_file', { path: '../outside.txt' }, workspaceRoot);
    const absolute = await executeVerifierFileTool('read_file', { path: outsideFile }, workspaceRoot);
    const windowsAbsolute = await executeVerifierFileTool(
      'read_file',
      { path: 'C:\\Windows\\win.ini' },
      workspaceRoot,
    );

    expect(traversal.isError).toBe(true);
    expect(absolute.isError).toBe(true);
    expect(windowsAbsolute.isError).toBe(true);
    expect(traversal.content).not.toContain(temporaryRoot);
    expect(absolute.content).not.toContain('outside workspace data');
  });

  it('rejects a symlink that resolves outside the workspace', async () => {
    if (process.platform === 'win32') return;
    await symlink(outsideFile, path.join(workspaceRoot, 'escape.txt'));

    const result = await executeVerifierFileTool('read_file', { path: 'escape.txt' }, workspaceRoot);

    expect(result.isError).toBe(true);
    expect(result.content).not.toContain('outside workspace data');
  });

  it('does not follow a directory symlink while searching', async () => {
    if (process.platform === 'win32') return;
    const externalDirectory = path.join(temporaryRoot, 'external');
    await mkdir(externalDirectory);
    await writeFile(path.join(externalDirectory, 'secret.txt'), 'must not appear');
    await symlink(externalDirectory, path.join(workspaceRoot, 'external-link'));

    const result = await executeVerifierFileTool(
      'grep_file',
      { path: '.', pattern: 'must not appear' },
      workspaceRoot,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe('No matches found.');
  });

  it('searches literal text and lists workspace directory entries', async () => {
    const grep = await executeVerifierFileTool(
      'grep_file',
      { path: 'src', pattern: 'answer = 42' },
      workspaceRoot,
    );
    const listing = await executeVerifierFileTool('list_dir', { path: 'src' }, workspaceRoot);

    expect(grep.isError).toBe(false);
    expect(grep.content).toContain('src/index.ts:1:');
    expect(listing.isError).toBe(false);
    expect(listing.content).toContain('index.ts');
  });

  it('never executes model-supplied shell commands', async () => {
    const result = await executeVerifierFileTool(
      'shell',
      { command: 'touch should-not-exist' },
      workspaceRoot,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('Unknown verifier file tool');
  });
});
