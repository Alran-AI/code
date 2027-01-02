import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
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
    await expect(write('new\n')).rejects.toThrow(/not a plain text file.*`rm`/u);
  });

  it('does not take a video that was left out of the request for known', async () => {
    file = join(root, 'clip.mp4');
    // Without a zero byte, so that only the way it was read can tell.
    await writeFile(file, 'not shown to the model');
    const result = await read();
    expect(result.details?.media).toMatchObject({ inline: false });
    await expect(write('new\n')).rejects.toThrow(/not a plain text file.*`rm`/u);
    expect(await readFile(file, 'utf8')).toBe('not shown to the model');
  });

  it('does not take the converted view of a notebook for its content', async () => {
    file = join(root, 'a.ipynb');
    const notebook = JSON.stringify({ cells: [{ cell_type: 'code', source: 'x = 1', outputs: [] }], metadata: { kept: 1 } });
    await writeFile(file, notebook);
    expect((await read()).text).toContain('x = 1');
    await expect(write('{}')).rejects.toThrow(/not a plain text file.*`rm`/u);
    expect(await readFile(file, 'utf8')).toBe(notebook);
  });

  it('never replaces a file that is too large to recognize', async () => {
    await writeFile(file, 'x'.repeat(79).concat('\n').repeat(210_000));
    await read({ limit: 5 });
    await fileKnowledgeOf(`knowledge-${session}`).learnAll(file);
    await expect(write('new\n')).rejects.toThrow(/too large to tell.*`edit`.*`rm`/u);
    expect((await stat(file)).size).toBe(16_800_000);
  });
});
