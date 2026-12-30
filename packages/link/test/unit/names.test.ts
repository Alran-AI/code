import { describe, expect, it } from 'vitest';

import { generateLinkName, disambiguateName, shortSessionId } from '../../src/names.js';

describe('generateLinkName', () => {
  it('produces a readable adjective-animal-number name', () => {
    const name = generateLinkName();
    expect(name).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
  });

  it('determines names from the injected random source', () => {
    const a = generateLinkName(() => 0.0);
    const b = generateLinkName(() => 0.0);
    expect(a).toBe(b);
  });
});

describe('shortSessionId', () => {
  it('uses the last alnum chars of the id', () => {
    expect(shortSessionId('mvs_0123456789abcdef0123456789abcdef')).toBe('cdef');
  });

  it('falls back to 0000 when the id has no alnum chars', () => {
    expect(shortSessionId('___-___')).toBe('0000');
    expect(shortSessionId('')).toBe('0000');
  });
});

describe('disambiguateName', () => {
  it('keeps unique names as-is', () => {
    expect(disambiguateName('alpha', 'mvs_0000000000000000000000000000beef', ['bravo'])).toBe(
      'alpha',
    );
  });

  it('appends the short id for duplicates', () => {
    const name = disambiguateName('alpha', 'mvs_0123456789abcdef0123456789ab1234', ['alpha']);
    expect(name).toBe('alpha-1234');
  });

  it('falls back to a generated name for empty input', () => {
    expect(disambiguateName('   ', 'mvs_00000000000000000000000000000000', [])).toMatch(
      /^[a-z]+-[a-z]+-\d{2}$/,
    );
  });

  it('two sessions with the same name get different display names', () => {
    const id1 = 'mvs_0000000000000000000000000000aaaa';
    const id2 = 'mvs_0000000000000000000000000000bbbb';
    const d1 = disambiguateName('shared', id1, ['shared']);
    const d2 = disambiguateName('shared', id2, ['shared']);
    expect(d1).not.toBe(d2);
  });
});
