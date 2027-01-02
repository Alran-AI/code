import { describe, expect, it } from 'vitest';

import { addLineNumbers } from './read-postprocess.js';

describe('addLineNumbers', () => {
  it('numbers lines starting at 1', () => {
    expect(addLineNumbers('a\nb\nc')).toBe('1\ta\n2\tb\n3\tc');
  });

  it('preserves a trailing newline', () => {
    expect(addLineNumbers('a\n')).toBe('1\ta\n');
  });

  it('handles content without a trailing newline', () => {
    expect(addLineNumbers('a')).toBe('1\ta');
  });

  it('returns empty content unchanged', () => {
    expect(addLineNumbers('')).toBe('');
  });

  it('supports a custom startLine', () => {
    expect(addLineNumbers('a\nb', 5)).toBe('5\ta\n6\tb');
  });

  it('normalizes startLine <= 0 to 1', () => {
    expect(addLineNumbers('a', 0)).toBe('1\ta');
    expect(addLineNumbers('a', -3)).toBe('1\ta');
  });

  it('writes every number without padding, whatever its width', () => {
    expect(addLineNumbers('a', 1)).toBe('1\ta');
    expect(addLineNumbers('a', 99)).toBe('99\ta');
    expect(addLineNumbers('a', 99999)).toBe('99999\ta');
    expect(addLineNumbers('line', 1000000)).toBe('1000000\tline');
  });

  it('numbers empty lines in the middle', () => {
    expect(addLineNumbers('a\n\nb')).toBe('1\ta\n2\t\n3\tb');
  });

  it('numbers a single line', () => {
    expect(addLineNumbers('hello')).toBe('1\thello');
  });

  it('keeps the trailing newline byte for copy-safe output', () => {
    const numbered = addLineNumbers('a\nb\n');
    expect(numbered.endsWith('\n')).toBe(true);
    expect(numbered).toBe('1\ta\n2\tb\n');
  });
});
