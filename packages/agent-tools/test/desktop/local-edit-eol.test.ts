import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalEditTool } from '../../src/desktop/local-pi-tools.js';

const ctx = { sessionId: 'eol-session', turnId: 'eol-turn' };

async function edit(
  tool: LocalEditTool,
  old_string: string,
  new_string: string,
  replace_all = false,
): Promise<void> {
  await tool.execute(ctx, {
    file_path: 'example.txt',
    old_string,
    new_string,
    replace_all,
  });
}

describe('LocalEditTool line endings', () => {
  let directory: string;
  let file: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'local-edit-eol-'));
    file = join(directory, 'example.txt');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('preserves untouched CRLF and LF lines in a mixed-EOL file (single edit)', async () => {
    await writeFile(file, Buffer.from('alpha\r\nbeta\nGAMMA\r\ndelta\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'GAMMA', 'CHANGED');

    expect(await readFile(file)).toEqual(
      Buffer.from('alpha\r\nbeta\nCHANGED\r\ndelta\n', 'utf8'),
    );
  });

  it('preserves untouched endings when the first line is LF and lines are mixed', async () => {
    await writeFile(file, Buffer.from('alpha\nbeta\r\ntarget\ndelta\r\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'target', 'CHANGED');

    expect(await readFile(file)).toEqual(
      Buffer.from('alpha\nbeta\r\nCHANGED\ndelta\r\n', 'utf8'),
    );
  });

  it('preserves pure-CRLF untouched lines and joins multiline newText with CRLF', async () => {
    await writeFile(file, Buffer.from('a\r\nb\r\nc\r\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'b', 'x\ny');

    expect(await readFile(file)).toEqual(Buffer.from('a\r\nx\r\ny\r\nc\r\n', 'utf8'));
  });

  it('matches a LF old_string against CRLF content and joins newText with the region ending', async () => {
    await writeFile(file, Buffer.from('a\r\nb\r\nc\r\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'a\nb', 'A\nB');

    expect(await readFile(file)).toEqual(Buffer.from('A\r\nB\r\nc\r\n', 'utf8'));
  });

  it('joins multiline newText with the first line ending of the replaced region in a mixed file', async () => {
    // Replaced region "b\nc": b's line ending is LF, c's is CRLF (outside the
    // match, so preserved). New internal joins use the region's first ending.
    await writeFile(file, Buffer.from('a\r\nb\nc\r\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'b\nc', 'x\ny');

    expect(await readFile(file)).toEqual(Buffer.from('a\r\nx\ny\r\n', 'utf8'));
  });

  it('preserves untouched endings with replace_all on a mixed-EOL file', async () => {
    await writeFile(file, Buffer.from('TOKEN\r\nmid\nTOKEN\r\ntail\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'TOKEN', 'NEW', true);

    expect(await readFile(file)).toEqual(
      Buffer.from('NEW\r\nmid\nNEW\r\ntail\n', 'utf8'),
    );
  });

  it('preserves untouched endings with multiline replace_all on a mixed-EOL file', async () => {
    await writeFile(file, Buffer.from('a\r\nTOKEN\nb\r\nc\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'TOKEN', 'X\nY', true);

    // The replaced line TOKEN ended with LF, so its internal new join is LF;
    // untouched a (CRLF) and b (CRLF) and c (LF) keep their exact endings.
    expect(await readFile(file)).toEqual(
      Buffer.from('a\r\nX\nY\nb\r\nc\n', 'utf8'),
    );
  });

  it('preserves LF-only files byte-exactly', async () => {
    await writeFile(file, Buffer.from('a\nb\nc\n', 'utf8'));

    await edit(new LocalEditTool(directory), 'b', 'x\ny');

    expect(await readFile(file)).toEqual(Buffer.from('a\nx\ny\nc\n', 'utf8'));
  });

  it('keeps an edited final unterminated line unterminated', async () => {
    await writeFile(file, Buffer.from('a\r\nlast', 'utf8'));

    await edit(new LocalEditTool(directory), 'last', 'CHANGED\nFINAL');

    expect(await readFile(file)).toEqual(Buffer.from('a\r\nCHANGED\r\nFINAL', 'utf8'));
  });

  it('preserves a final line without a trailing ending and untouched endings', async () => {
    await writeFile(file, Buffer.from('a\r\ntarget\nlast', 'utf8'));

    await edit(new LocalEditTool(directory), 'target', 'CHANGED');

    expect(await readFile(file)).toEqual(Buffer.from('a\r\nCHANGED\nlast', 'utf8'));
  });
});
