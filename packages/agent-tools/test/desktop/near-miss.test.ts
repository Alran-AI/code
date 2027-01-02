import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closestTextHint, findClosestText } from '../../src/desktop/closest-text.js';
import { LocalGrepTool } from '../../src/desktop/local-grep.js';
import { LocalEditTool, LocalReadTool } from '../../src/desktop/local-pi-tools.js';
import { missingPathHint } from '../../src/desktop/path-hints.js';

const source = [
  "import { add } from './money.js';",
  'export function total(items) {',
  '  let subtotal = 0;',
  '  for (const item of items) subtotal = add(subtotal, item.price);',
  '  return subtotal;',
  '}',
  '',
].join('\n');

let root: string;
const context = { sessionId: 'near-miss' } as never;
const file = (name: string) => join(root, name);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'near-miss-'));
  await mkdir(file('src'));
  await writeFile(file('src/order.js'), source);
  await writeFile(file('.env'), 'TOKEN=1\n');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('a path that is not there', () => {
  it.each(['src/orders.js', 'src/order.ts', 'src/ORDER.mjs', 'src/odrer.js', 'order.js', 'lib/order.js'])(
    'names the file that was probably meant for %s',
    async (asked) => {
      await expect(new LocalReadTool(root).execute(context, { path: file(asked) })).rejects.toThrow(
        `Did you mean ${file('src/order.js')}?`,
      );
    },
  );

  it('says so for an edit as well', async () => {
    const edit = new LocalEditTool(root).execute(context, {
      file_path: file('order.js'),
      old_string: 'a',
      new_string: 'b',
    });
    await expect(edit).rejects.toThrow(`Did you mean ${file('src/order.js')}?`);
  });

  it('names nothing secret, nothing unrelated and nothing outside the workspace', async () => {
    expect(await missingPathHint(file('.envy'), root)).toBe('');
    expect(await missingPathHint(file('src/payment.js'), root)).toBe('');
    expect(await missingPathHint(join(root, '..', 'order.js'), root)).toBe('');
  });
});

describe('reading a directory', () => {
  it('lists it, without what is secret', async () => {
    const result = await new LocalReadTool(root).execute(context, { path: root });
    expect(result.text).toBe(`${root} is a directory, not a file. It contains:\nsrc/`);
  });

  it('does not let the whole of it be overwritten as if it had been read', async () => {
    await new LocalReadTool(root).execute(context, { path: file('src') });
    const result = await new LocalReadTool(root).execute(context, { path: file('src') });
    expect(result.text).toContain('order.js');
  });
});

describe('a search pattern that is no expression', () => {
  const grep = (pattern: string) =>
    new LocalGrepTool(root).execute(context, { pattern, path: file('src') });

  it('is searched as text, and the result says so', async () => {
    const result = await grep('add(');
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain('it was searched as plain text');
    expect(result.text).toContain('subtotal = add(subtotal, item.price)');
  });

  it('stays an error when it has alternatives, which plain text cannot express', async () => {
    const result = await grep('add(|sub(');
    expect(result.isError).toBe(true);
  });
});

describe('an edit whose old text is not there', () => {
  const edit = (old_string: string, new_string: string) =>
    new LocalEditTool(root).execute(context, {
      file_path: file('src/order.js'),
      old_string,
      new_string,
    });

  it('shows the line that was meant, although not one line was right', async () => {
    await expect(edit('let subtotl = 0;', 'let subtotal = 1;')).rejects.toThrow(
      /indentation included\.\n\nClosest text in the file, from line 3:\n {2}let subtotal = 0;/u,
    );
  });

  it('says that the change is made already', async () => {
    await expect(edit('  let sum = 0;', '  let subtotal = 0;')).rejects.toThrow(
      'The file already contains the new text, from line 3',
    );
  });

  it('does not say so for a new text that says little, or occurs twice', async () => {
    expect(await closestTextHint(file('src/order.js'), 'gone', '}')).not.toContain('already');
    expect(await closestTextHint(file('src/order.js'), 'gone', 'subtotal = ')).not.toContain('already');
  });

  it('still shows nothing when nothing is like it', () => {
    expect(findClosestText(source, 'const connection = await openDatabase();')).toBeUndefined();
  });
});
