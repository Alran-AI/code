import { readFileSync } from 'node:fs';
import { countTokens } from 'gpt-tokenizer/model/gpt-4o';
import { describe, expect, it } from 'vitest';
import { buildTokenTable, tokenTablePath } from '../../../../scripts/token-table.mjs';
import { countO200kTokens, createO200kCounter } from '../src/o200k-counter.js';

const reference = (text: string) => countTokens(text, { allowedSpecial: 'all' });

/** Repeatable pseudo random numbers, so a failure can be run again. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

describe('the o200k token counter', () => {
  it('ships the table of the reference tokenizer', () => {
    expect(buildTokenTable().equals(readFileSync(tokenTablePath))).toBe(true);
  });

  it.each([
    ['nothing', ''],
    ['one letter', 'a'],
    ['a sentence', 'The quick brown fox jumps over the lazy dog.'],
    ['contractions', "I'm sure they've said it's theirs, WE'LL SEE."],
    ['numbers', '1 22 333 4444 55555 3.14159 2026-12-30'],
    ['white space', ' \n\n  \t\r\n   x   \n'],
    ['other scripts', 'Größe Жизнь ภาษาไทย 한국어 हिन्दी'],
    ['emoji', '👩‍💻 ⭐⭐⭐ 👍🏽'],
    ['half of a character', 'a\ud83d b\udc00'],
    ['a long word', 'x'.repeat(4_096)],
    ['a special token inside text', 'a <|im_start|> b'],
  ])('agrees with the reference on %s', (_name, text) => {
    expect(countO200kTokens(text)).toBe(reference(text));
  });

  it('agrees with the reference on source code', () => {
    for (const file of ['o200k-counter.ts', 'token-estimator.ts', 'manager.ts']) {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      expect(countO200kTokens(text), file).toBe(reference(text));
    }
  });

  it('agrees with the reference on random text', () => {
    const next = numbers(7);
    const alphabets = [
      'abcdefghij XYZ', ' \n\r\t\u3000\u00a0', 'äöüßéñ ÄÖÜ', 'Жди ไทย 한글', '0123456789.,', "'sStTdDmMlLvVeErR ",
      '{}[]()<>=;:/\\|"`~!@#$%^&*-_+?', '\u{1f600}\u{1f9d1}\u200d\u2b50\ufe0f', '\u0301\u093f a',
    ];
    for (let round = 0; round < 5_000; round += 1) {
      let text = '';
      let alphabet = alphabets[next(alphabets.length)]!;
      for (let left = 1 + next(40); left > 0; left -= 1) {
        if (next(6) === 0) alphabet = alphabets[next(alphabets.length)]!;
        text += next(30) === 0 ? String.fromCharCode(next(0x3000)) : alphabet[next(alphabet.length)];
      }
      expect(countO200kTokens(text), JSON.stringify(text)).toBe(reference(text));
    }
  });

  it('counts special tokens as text and does not throw', () => {
    expect(countO200kTokens('<|endoftext|>')).toBeGreaterThan(1);
  });

  it('refuses a damaged table', () => {
    const table = readFileSync(tokenTablePath);
    expect(() => createO200kCounter(table.subarray(0, -1), 199_998)).toThrow('damaged');
  });
});
