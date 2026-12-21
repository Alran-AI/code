import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalEditTool } from '../../src/desktop/local-pi-tools.js';

const ctx = { sessionId: 'unicode-escape-session', turnId: 'unicode-escape-turn' };

// Literal backslash-u text as a model may send when it JSON-escapes edit
// inputs but the escaping survives to the tool as `\uXXXX` characters.
const ESC = '\\u';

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

function expectNoCurlyQuotes(content: string): void {
  expect(content).not.toContain('\u2018');
  expect(content).not.toContain('\u2019');
  expect(content).not.toContain('\u201C');
  expect(content).not.toContain('\u201D');
}

describe('LocalEditTool \\uXXXX escape decoding', () => {
  let directory: string;
  let file: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'local-edit-unicode-escape-'));
    file = join(directory, 'example.txt');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('matches ASCII text given as \\uXXXX escapes and writes ASCII new text', async () => {
    await writeFile(file, "const label = 'don't break';\n", 'utf8');

    // oldText carries literal \u0027 escapes; newText carries \u0027 too.
    await edit(
      new LocalEditTool(directory),
      `const label = ${ESC}0027don${ESC}0027t break${ESC}0027;`,
      `const label = ${ESC}0027changed${ESC}0027;`,
    );

    const content = await readFile(file, 'utf8');
    expectNoCurlyQuotes(content);
    expect(content).toBe("const label = 'changed';\n");
  });

  it('decodes \\u201C/\\u201D escapes in newText to the stated codepoints only', async () => {
    await writeFile(file, 'const msg = "hi";\n', 'utf8');

    await edit(
      new LocalEditTool(directory),
      'const msg = "hi";',
      `const msg = ${ESC}201Cbye${ESC}201D;`,
    );

    // The model explicitly escaped U+201C/U+201D, so those codepoints land
    // faithfully; nothing else is smart-quote-normalized.
    expect(await readFile(file, 'utf8')).toBe('const msg = \u201Cbye\u201D;\n');
  });

  it('still matches and edits a real curly quote in file and oldText', async () => {
    await writeFile(file, 'const prose = \u2018don\u2019t\u2019;\n', 'utf8');

    await edit(new LocalEditTool(directory), '\u2018don\u2019t\u2019', '\u2018fixed\u2019');

    expect(await readFile(file, 'utf8')).toBe('const prose = \u2018fixed\u2019;\n');
  });

  it('preserves literal \\n and \\t sequences in old and new text', async () => {
    await writeFile(file, 'pattern = "a\\nb\\t";\n', 'utf8');

    await edit(new LocalEditTool(directory), '"a\\nb\\t"', '"x\\ny\\t"');

    expect(await readFile(file, 'utf8')).toBe('pattern = "x\\ny\\t";\n');
  });

  it('does not decode a backslash-escaped \\\\uXXXX sequence', async () => {
    await writeFile(file, 'text = "\\\\u0027";\n', 'utf8');

    await edit(new LocalEditTool(directory), '"\\\\u0027"', '"plain"');

    expect(await readFile(file, 'utf8')).toBe('text = "plain";\n');
  });

  it('decodes \\uXXXX escapes with replace_all', async () => {
    await writeFile(file, "'a' and 'b'\n", 'utf8');

    await edit(new LocalEditTool(directory), ESC + '0027', `${ESC}0022`, true);

    const content = await readFile(file, 'utf8');
    expectNoCurlyQuotes(content);
    expect(content).toBe('"a" and "b"\n');
  });

  it('decodes a surrogate-pair escape \\uD83D\\uDE00 in newText', async () => {
    await writeFile(file, 'marker = "x";\n', 'utf8');

    await edit(
      new LocalEditTool(directory),
      'marker = "x";',
      `marker = "${ESC}d83d${ESC}de00";`,
    );

    expect(await readFile(file, 'utf8')).toBe('marker = "\uD83D\uDE00";\n');
  });
});
