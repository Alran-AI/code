/**
 * Counts o200k_base tokens from one compact table.
 *
 * A tokenizer library keeps every one of the 200,000 tokens as a string and as a map entry. That took
 * about 70 MB and half a second in every process. Here all tokens are one block of bytes, found
 * through a hash table of plain numbers. Only counting is offered, no token ids and no decoding.
 *
 * Special-token literals such as `<|endoftext|>` are counted as the ordinary text they are.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN_COUNT = 199_998;
const TABLE_FILE = 'o200k-tokens.bin';
/** Longest token of o200k_base, in bytes. */
const LONGEST_TOKEN = 128;
const NO_RANK = 0x7fff_ffff;
const SLOT_BITS = 19;
const SLOT_MASK = (1 << SLOT_BITS) - 1;

const LETTERS_LOWER = String.raw`[\p{Ll}\p{Lm}\p{Lo}\p{M}]`;
const LETTERS_UPPER = String.raw`[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]`;
const CONTRACTION = String.raw`(?:'(?:[sS]|[dD]|[mM]|[tT]|[lL][lL]|[vV][eE]|[rR][eE]))?`;
/** The o200k_base split pattern. Its alternatives cover every character, so pieces follow each other. */
const PIECE = String.raw`[^\r\n\p{L}\p{N}]?${LETTERS_UPPER}*${LETTERS_LOWER}+${CONTRACTION}|[^\r\n\p{L}\p{N}]?${LETTERS_UPPER}+${LETTERS_LOWER}*${CONTRACTION}|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n/]*|\s*[\r\n]+|\s+(?!\S)|\s+`;

let shared: ((text: string) => number) | undefined;

/** Counts with the table that ships with Alran Code. It is read when something is counted for the first time. */
export function countO200kTokens(text: string): number {
  shared ??= createO200kCounter(readTable(), TOKEN_COUNT);
  return shared(text);
}

function readTable(): Uint8Array {
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    // Beside the built CLI.
    return readFileSync(join(here, 'assets', TABLE_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Beside these sources.
    return readFileSync(join(here, '..', 'assets', TABLE_FILE));
  }
}

/**
 * @param table `tokenCount` lengths, one byte each, then the bytes of all tokens, both in rank order.
 */
export function createO200kCounter(table: Uint8Array, tokenCount: number): (text: string) => number {
  const lengths = table.subarray(0, tokenCount);
  const bytes = table.subarray(tokenCount);
  const starts = new Uint32Array(tokenCount);
  // Rank + 1 by hash with linear probing; 0 is an empty slot.
  const slots = new Uint32Array(1 << SLOT_BITS);
  let end = 0;
  for (let rank = 0; rank < tokenCount; rank += 1) {
    const length = lengths[rank]!;
    starts[rank] = end;
    let slot = hash(bytes, end, end + length);
    while (slots[slot] !== 0) slot = (slot + 1) & SLOT_MASK;
    slots[slot] = rank + 1;
    end += length;
  }
  if (end !== bytes.length) throw new Error('The o200k token table is damaged.');

  const encoder = new TextEncoder();
  const pattern = new RegExp(PIECE, 'gu');
  let piece = new Uint8Array(1024);
  let next = new Int32Array(1024);
  let ranks = new Int32Array(1024);

  function rankOf(from: number, to: number): number {
    const length = to - from;
    if (length > LONGEST_TOKEN) return NO_RANK;
    for (let slot = hash(piece, from, to); ; slot = (slot + 1) & SLOT_MASK) {
      const entry = slots[slot]!;
      if (entry === 0) return NO_RANK;
      const rank = entry - 1;
      if (lengths[rank] !== length) continue;
      const start = starts[rank]!;
      let same = 0;
      while (same < length && bytes[start + same] === piece[from + same]) same += 1;
      if (same === length) return rank;
    }
  }

  /** Writes a piece as UTF-8 and returns its length. */
  function write(text: string, from: number, to: number): number {
    const most = (to - from) * 3;
    if (most > piece.length) {
      piece = new Uint8Array(most * 2);
      next = new Int32Array(most * 2);
      ranks = new Int32Array(most * 2);
    }
    for (let index = from; index < to; index += 1) {
      const unit = text.charCodeAt(index);
      if (unit > 0x7f) return encoder.encodeInto(text.slice(from, to), piece).written;
      piece[index - from] = unit;
    }
    return to - from;
  }

  /** Byte pair merging: always joins the neighbours that form the token with the lowest rank. */
  function countMerged(length: number): number {
    // Parts are linked by their first byte; ranks[i] belongs to the part at i joined with the next one.
    for (let index = 0; index < length; index += 1) {
      next[index] = index + 1;
      ranks[index] = index + 2 <= length ? rankOf(index, index + 2) : NO_RANK;
    }
    let parts = length;
    for (;;) {
      let lowest = NO_RANK;
      let at = -1;
      let before = -1;
      for (let index = 0, previous = -1; index < length; previous = index, index = next[index]!) {
        if (ranks[index]! < lowest) {
          lowest = ranks[index]!;
          at = index;
          before = previous;
        }
      }
      if (at < 0) return parts;
      const joined = next[next[at]!]!;
      next[at] = joined;
      parts -= 1;
      ranks[at] = joined < length ? rankOf(at, next[joined]!) : NO_RANK;
      if (before >= 0) ranks[before] = rankOf(before, joined);
    }
  }

  return (text) => {
    let tokens = 0;
    let from = 0;
    pattern.lastIndex = 0;
    while (from < text.length && pattern.test(text)) {
      const to = pattern.lastIndex;
      const length = write(text, from, to);
      tokens += rankOf(0, length) !== NO_RANK ? 1 : countMerged(length);
      from = to;
    }
    return tokens;
  };
}

function hash(source: Uint8Array, from: number, to: number): number {
  let value = 0x811c_9dc5;
  for (let index = from; index < to; index += 1) value = Math.imul(value ^ source[index]!, 0x0100_0193);
  value ^= value >>> 15;
  return (Math.imul(value, 0x2c1b_3c6d) >>> 13) & SLOT_MASK;
}
