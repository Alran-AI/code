import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findClosestText } from '../../src/desktop/closest-text.js';
import { LocalEditTool, LocalReadTool } from '../../src/desktop/local-pi-tools.js';
import { groupGrepLinesByFile } from '../../src/shared/grep-parse.js';

const source = [
  'export function add(a, b) {',
  '  // adds',
  '  return a + b;',
  '}',
  '',
  'export function sub(a, b) {',
  '  return a - b;',
  '}',
  '',
].join('\n');

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'closest-text-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const context = { sessionId: 's' } as never;

describe('a failed edit', () => {
  it('shows the passage that was probably meant', async () => {
    const file = join(root, 'math.js');
    await writeFile(file, source);
    const edit = new LocalEditTool(root).execute(context, {
      file_path: file,
      old_string: 'export function sub(a, b) {\n    // subtracts\n    return a - b;\n}',
      new_string: 'x',
    });
    await expect(edit).rejects.toThrow(
      /Could not find[\s\S]*from line 6:\nexport function sub\(a, b\) \{\n {2}return a - b;\n\}/u,
    );
  });

  it('shows nothing from a file with secrets', async () => {
    const file = join(root, '.env');
    await writeFile(file, 'NAME=a\nTOKEN=secret-value\n');
    const edit = new LocalEditTool(root).execute(context, {
      file_path: file,
      old_string: 'NAME=a\nTOKEN=other',
      new_string: 'x',
    });
    await expect(edit).rejects.toThrow(/Could not find/u);
    await expect(edit).rejects.not.toThrow(/secret-value/u);
  });

  it('gives no passage when nothing in the file is close', () => {
    expect(findClosestText(source, 'class Other {\n  run() {}\n}')).toBeUndefined();
  });
});

describe('compact results', () => {
  it('puts the line number and a tab before each line that read returns', async () => {
    const file = join(root, 'math.js');
    await writeFile(file, source);
    const result = await new LocalReadTool(root).execute(context, {
      path: file,
      offset: 6,
      limit: 2,
    });
    expect(result.text).toContain('6\texport function sub(a, b) {\n7\t  return a - b;');
  });

  it('takes an old text that still has the line numbers of read', async () => {
    const file = join(root, 'math.js');
    await writeFile(file, source);
    await new LocalEditTool(root).execute(context, {
      file_path: file,
      old_string: '6\texport function sub(a, b) {\n7\t  return a - b;',
      new_string: '6\texport function sub(a, b) {\n7\t  return b - a;',
    });
    const result = await new LocalReadTool(root).execute(context, { path: file, offset: 6 });
    expect(result.text).toContain('7\t  return b - a;');
  });

  it('names a file once above its matches', () => {
    const text = 'src/a.ts:1:one\nsrc/a.ts:2-near\n--\nsrc/a.ts:9:two\nsrc/b.ts:3:x: 4\n\n[note]';
    expect(groupGrepLinesByFile(text, ['src/a.ts', 'src/b.ts'])).toBe(
      'src/a.ts\n1:one\n2-near\n--\n9:two\nsrc/b.ts\n3:x: 4\n\n[note]',
    );
  });
});
