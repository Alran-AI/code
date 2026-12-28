import { describe, expect, it } from 'vitest';
import { normalizeEditsForLineNumberRetry } from './edit-line-number-retry.js';
import { addLineNumbers, readNumberedBlock } from './read-postprocess.js';

const normalize = (oldText: string, newText: string) =>
  normalizeEditsForLineNumberRetry([{ oldText, newText }]);

describe('edits copied from read output', () => {
  it('loses the numbers that read put in front', () => {
    const copied = addLineNumbers('alpha\n\n  beta\n', 9);
    expect(readNumberedBlock(copied)).toEqual({ text: 'alpha\n\n  beta\n', first: 9 });
    expect(normalize('4\ta\n5\tb', '4\ta\n5\tc\n6\td')).toEqual([{ oldText: 'a\nb', newText: 'a\nc\nd' }]);
    // Empty lines often lose their number on the way.
    expect(normalize('4\ta\n\n6\tb', 'x')).toEqual([{ oldText: 'a\n\nb', newText: 'x' }]);
  });

  it('keeps the numbers that belong to the file', () => {
    expect(normalize('42\tAnna\n17\tOtto', '42\tAnna')).toBeNull();
    expect(normalize('0\tzero', '0\tnull')).toBeNull();
    // The old line is numbered by read, the new one is a table row of its own.
    expect(normalize('1\t42\tAnna', '44\tCarla')).toEqual([{ oldText: '42\tAnna', newText: '44\tCarla' }]);
  });

  it('does not guess when the new text is numbered only in part', () => {
    expect(normalize('4\ta\n5\tb', '4\ta\nc')).toBeNull();
  });
});
