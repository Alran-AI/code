import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { countTokens } from 'gpt-tokenizer/model/gpt-4o';
import { describe, expect, it } from 'vitest';
import { countO200kTokens } from '../src/o200k-counter.js';

const require = createRequire(import.meta.url);
const vocabulary = readFileSync(
  require.resolve('gpt-tokenizer/data/o200k_base.tiktoken'),
  'utf8',
)
  .split('\n')
  .filter(Boolean)
  .map((line) => Buffer.from(line.slice(0, line.indexOf(' ')), 'base64').toString('utf8'));

const reference = (text: string) => countTokens(text, { allowedSpecial: 'all' });
const differences = (texts: string[]) =>
  texts.filter((text) => countO200kTokens(text) !== reference(text));

describe('countO200kTokens', () => {
  it('counts vocabulary entries and their neighbours like gpt-tokenizer', () => {
    const texts: string[] = [];
    for (let index = 0; index < vocabulary.length; index += 97) {
      texts.push(vocabulary[index]!);
      texts.push(vocabulary[index]! + vocabulary[(index * 31) % vocabulary.length]!);
    }
    expect(differences(texts)).toEqual([]);
  });

  it('counts mixed, broken and special input like gpt-tokenizer', () => {
    const atoms = [
      'a', 'T', 'ing', ' ', '  ', '\n', '\r\n', '\t', '0', '9', '.', "'ll", '_', '/', '{', '"',
      'é', 'ß', 'ж', '中', '한', '\u0301', '⭐', '👨‍👩‍👧', '\u3000', '\u00a0', '\ufeff', '\ufffd',
      '\ud800', '\udc00', '\u0000', '<|endoftext|>', '<|im_start|>', '<|',
    ];
    let seed = 1;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % limit;
    };
    const texts = Array.from({ length: 4_000 }, () =>
      Array.from({ length: 1 + random(30) }, () => atoms[random(atoms.length)]).join(''),
    );
    texts.push('', '\ufeff', '\ufeffusing', '<|endoftext|><|im_start|>rest', 'x<|endoftext|>');
    texts.push('⭐'.repeat(256), ' '.repeat(3_000), 'ab'.repeat(2_000));
    expect(differences(texts)).toEqual([]);
  });
});
