import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileKnowledgeOf } from '../../src/desktop/file-knowledge.js';
import { LocalEditTool, LocalReadTool, LocalWriteTool } from '../../src/desktop/local-pi-tools.js';

const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join('');

let root: string;
let file: string;
let session = 0;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'file-knowledge-'));
  file = join(root, 'a.js');
  session += 1;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const context = (id = `knowledge-${session}`) => ({ sessionId: id, turnId: 't' }) as never;
const read = (range: { offset?: number; limit?: number } = {}, id?: string) =>
  new LocalReadTool(root).execute(context(id), { path: file, ...range });
const write = (content: string, id?: string) =>
  new LocalWriteTool(root).execute(context(id), { path: file, content });
const edit = (old_string: string, new_string: string) =>
  new LocalEditTool(root).execute(context(), { file_path: file, old_string, new_string });

describe('write over an existing file', () => {
  it('is refused when the file was never read, and names the next step', async () => {
    await writeFile(file, 'old\n');
    await expect(write('new\n')).rejects.toThrow(/already exists and you have not read it\. `read` it first, then use `edit`/u);
    expect(await readFile(file, 'utf8')).toBe('old\n');
  });

  it('goes through after the file was read', async () => {
    await writeFile(file, 'old\n');
    await read();
    await write('new\n');
    expect(await readFile(file, 'utf8')).toBe('new\n');
  });

  it('is refused after reading only a part, until the rest was read too', async () => {
    await writeFile(file, lines(60));
    await read({ limit: 20 });
    await expect(write('new\n')).rejects.toThrow(/only lines 1-20 of 60 .*`edit`.*offset=21/u);
    await read({ offset: 21 });
    await write('new\n');
    expect(await readFile(file, 'utf8')).toBe('new\n');
  });

  it('is refused when somebody else changed the file after it was read', async () => {
    await writeFile(file, 'old\n');
    await read();
    await writeFile(file, 'from the user\n');
    await expect(write('new\n')).rejects.toThrow(/changed on disk since you last saw it\. `read` it again/u);
    await read();
    await write('new\n');
  });

  it('needs no reading for a file the session made itself, also after its own edits', async () => {
    await write('one\n');
    await write('two\n');
    await edit('two', 'three');
    await write('four\n');
    expect(await readFile(file, 'utf8')).toBe('four\n');
  });

  it('does not take an edit for having read the whole file', async () => {
    await writeFile(file, lines(60));
    await edit('line 7\n', 'line seven\n');
    await expect(write('new\n')).rejects.toThrow(/Nothing was written/u);
  });

  it('knows a file again that was only moved', async () => {
    const old = join(root, 'old.js');
    await writeFile(old, 'old\n');
    await new LocalReadTool(root).execute(context(), { path: old });
    await rename(old, file);
    await write('new\n');
  });

  it('keeps sessions apart', async () => {
    await writeFile(file, 'old\n');
    await read({}, 'parent');
    await expect(write('new\n', 'child')).rejects.toThrow(/have not read it/u);
  });

  it('lets an empty file be filled and the same content be written again', async () => {
    await writeFile(file, '');
    await write('new\n');
    await writeFile(file, 'same\n');
    await write('same\n');
  });

  it('knows a file that a command printed in full', async () => {
    await writeFile(file, 'old\n');
    await fileKnowledgeOf(`knowledge-${session}`).learnAll(file);
    await write('new\n');
  });

  it('does not ask to read what cannot be read', async () => {
    await writeFile(file, Buffer.from([1, 0, 2, 0]));
    await expect(write('new\n')).rejects.toThrow(/not a text file.*`rm`/u);
  });
});
