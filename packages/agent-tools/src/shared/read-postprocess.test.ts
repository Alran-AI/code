import { describe, expect, it } from 'vitest';

import { addLineNumbers } from './read-postprocess.js';

describe('addLineNumbers', () => {
  it('numbers lines starting at 1', () => {
    expect(addLineNumbers('a\nb\nc')).toBe('     1→a\n     2→b\n     3→c');
  });

  it('preserves a trailing newline', () => {
    expect(addLineNumbers('a\n')).toBe('     1→a\n');
  });

  it('handles content without a trailing newline', () => {
    expect(addLineNumbers('a')).toBe('     1→a');
  });

  it('returns empty content unchanged', () => {
    expect(addLineNumbers('')).toBe('');
  });

  it('supports a custom startLine', () => {
    expect(addLineNumbers('a\nb', 5)).toBe('     5→a\n     6→b');
  });

  it('normalizes startLine <= 0 to 1', () => {
    expect(addLineNumbers('a', 0)).toBe('     1→a');
    expect(addLineNumbers('a', -3)).toBe('     1→a');
  });

  it('uses unpadded format for 6-digit line numbers', () => {
    expect(addLineNumbers('line', 999999)).toBe('999999→line');
    expect(addLineNumbers('line', 1000000)).toBe('1000000→line');
  });

  it('pads line numbers under 6 digits to width 6', () => {
    expect(addLineNumbers('a', 1)).toBe('     1→a');
    expect(addLineNumbers('a', 99)).toBe('    99→a');
    expect(addLineNumbers('a', 99999)).toBe(' 99999→a');
  });

  it('numbers empty lines in the middle', () => {
    expect(addLineNumbers('a\n\nb')).toBe('     1→a\n     2→\n     3→b');
  });

  it('numbers a single line', () => {
    expect(addLineNumbers('hello')).toBe('     1→hello');
  });

  it('keeps the trailing newline byte for copy-safe output', () => {
    const numbered = addLineNumbers('a\nb\n');
    expect(numbered.endsWith('\n')).toBe(true);
    expect(numbered).toBe('     1→a\n     2→b\n');
  });
});
