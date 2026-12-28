/**
 * Counts o200k_base tokens exactly as `gpt-tokenizer/model/gpt-4o` does with
 * `allowedSpecial: 'all'`, without its in-memory tables.
 *
 * gpt-tokenizer builds two maps of 200k entries when it is imported, which cost
 * every process that runs a turn a quarter of a second and 70 MB. Here the
 * ranks are one binary hash table of about 4 MB. The bundle ships it beside
 * `cli.js` (see `scripts/build.mjs`); a run from source builds it from the
 * package's rank file on first use.
 */
import { Buffer, isUtf8 } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { O200K_TOKEN_SPLIT_REGEX } from 'gpt-tokenizer/encodingParams/constants';
import {
  EndOfPrompt,
  EndOfText,
  FimMiddle,
  FimPrefix,
  FimSuffix,
  ImEnd,
  ImSep,
  ImStart,
} from 'gpt-tokenizer/specialTokens';

export const O200K_RANK_TABLE_FILE = 'o200k_base.ranks';

const MAGIC = 0x524b324f; // "O2KR"
const HEADER_WORDS = 4;
/** A power of two with less than half of the slots taken, so probe chains stay short. */
const SLOT_COUNT = 1 << 19;
/** Most pieces repeat; the whole cache is dropped when it is full. */
const MAX_CACHED_PIECES = 20_000;

const SPECIAL_TOKEN = new RegExp(
  [EndOfText, FimPrefix, FimMiddle, FimSuffix, ImStart, ImEnd, ImSep, EndOfPrompt]
    .map((token) => token.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&'))
    .join('|'),
  'y',
);

interface RankTable {
  /** Token `rank` is `bytes.subarray(offsets[rank], offsets[rank + 1])`. */
  offsets: Uint32Array;
  /** Open addressing by token bytes; a slot holds `rank + 1`, 0 is free. */
  slots: Uint32Array;
  bytes: Uint8Array;
}

function hashBytes(bytes: Uint8Array, start: number, end: number): number {
  let hash = 0x811c9dc5;
  for (let index = start; index < end; index += 1) {
    hash = Math.imul(hash ^ bytes[index]!, 0x01000193);
  }
  return hash >>> 0;
}

function startsWithByteOrderMark(bytes: Uint8Array, at: number): boolean {
  return bytes[at] === 0xef && bytes[at + 1] === 0xbb && bytes[at + 2] === 0xbf;
}

/** Converts a `.tiktoken` rank file (`<base64 token> <rank>` lines) into the binary table. */
export function buildO200kRankTable(tiktoken: string): Buffer {
  const tokens: Buffer[] = [];
  for (const line of tiktoken.split('\n')) {
    const separator = line.indexOf(' ');
    if (separator < 0) continue;
    const token = Buffer.from(line.slice(0, separator), 'base64');
    // gpt-tokenizer never finds a token that is valid UTF-8 and starts with a
    // byte order mark (its lookup drops the mark), so it is left out here too.
    if (startsWithByteOrderMark(token, 0) && isUtf8(token)) continue;
    tokens[Number(line.slice(separator + 1))] = token;
  }
  const byteLength = tokens.reduce((total, token) => total + token.length, 0);
  const table = Buffer.alloc((HEADER_WORDS + tokens.length + 1 + SLOT_COUNT) * 4 + byteLength);
  const words = new Uint32Array(table.buffer, table.byteOffset, (table.length - byteLength) / 4);
  words.set([MAGIC, tokens.length, SLOT_COUNT, byteLength]);
  const offsets = words.subarray(HEADER_WORDS, HEADER_WORDS + tokens.length + 1);
  const slots = words.subarray(HEADER_WORDS + tokens.length + 1);
  const bytes = table.subarray(table.length - byteLength);
  let offset = 0;
  for (let rank = 0; rank < tokens.length; rank += 1) {
    offsets[rank] = offset;
    const token = tokens[rank];
    if (!token) continue;
    bytes.set(token, offset);
    let slot = hashBytes(token, 0, token.length) & (SLOT_COUNT - 1);
    while (slots[slot] !== 0) slot = (slot + 1) & (SLOT_COUNT - 1);
    slots[slot] = rank + 1;
    offset += token.length;
  }
  offsets[tokens.length] = offset;
  return table;
}

function parseRankTable(file: Buffer): RankTable {
  const aligned = file.byteOffset % 4 === 0 ? file : Buffer.from(new Uint8Array(file).buffer);
  const header = new Uint32Array(aligned.buffer, aligned.byteOffset, HEADER_WORDS);
  const [magic, tokenCount, slotCount, byteLength] = header as unknown as number[];
  const wordCount = HEADER_WORDS + tokenCount! + 1 + slotCount!;
  if (magic !== MAGIC || aligned.length !== wordCount * 4 + byteLength!) {
    throw new Error(`${O200K_RANK_TABLE_FILE} is damaged`);
  }
  const words = new Uint32Array(aligned.buffer, aligned.byteOffset, wordCount);
  return {
    offsets: words.subarray(HEADER_WORDS, HEADER_WORDS + tokenCount! + 1),
    slots: words.subarray(HEADER_WORDS + tokenCount! + 1),
    bytes: aligned.subarray(wordCount * 4),
  };
}

function readRankTable(): Buffer {
  try {
    return readFileSync(new URL(`./${O200K_RANK_TABLE_FILE}`, import.meta.url));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const source = createRequire(import.meta.url).resolve('gpt-tokenizer/data/o200k_base.tiktoken');
    return buildO200kRankTable(readFileSync(source, 'utf8'));
  }
}

let rankTable: RankTable | undefined;

/** The rank of the token made of `piece[start, end)`, or -1. */
function rankOf(table: RankTable, piece: Uint8Array, start: number, end: number): number {
  const { offsets, slots, bytes } = table;
  const length = end - start;
  const mask = slots.length - 1;
  for (let slot = hashBytes(piece, start, end) & mask; ; slot = (slot + 1) & mask) {
    const rank = slots[slot]! - 1;
    if (rank < 0) return -1;
    const offset = offsets[rank]!;
    if (offsets[rank + 1]! - offset !== length) continue;
    let index = 0;
    while (index < length && bytes[offset + index] === piece[start + index]) index += 1;
    if (index === length) return rank;
  }
}

/**
 * The rank a merge of `piece[start, end)` would get. gpt-tokenizer looks valid
 * UTF-8 up as the string a `TextDecoder` returns, which drops a leading byte
 * order mark; the counts have to stay the same.
 */
function mergeRank(table: RankTable, piece: Uint8Array, start: number, end: number): number {
  if (startsWithByteOrderMark(piece, start)) {
    // The slice is valid UTF-8 when it ends on a character boundary.
    if (end === piece.length || (piece[end]! & 0xc0) !== 0x80) start += 3;
  }
  const rank = start < end ? rankOf(table, piece, start, end) : -1;
  return rank < 0 ? Number.POSITIVE_INFINITY : rank;
}

/** How many tokens byte pair encoding leaves of `piece`: merge the lowest rank until none is left. */
function countMergedParts(table: RankTable, piece: Uint8Array): number {
  const length = piece.length;
  // `starts[0..parts]` bound the parts; `ranks[i]` is the rank of joining part i and i+1.
  const starts = new Int32Array(length + 1);
  const ranks = new Float64Array(length).fill(Number.POSITIVE_INFINITY);
  for (let index = 0; index <= length; index += 1) starts[index] = index;
  for (let index = 0; index + 2 <= length; index += 1) {
    ranks[index] = mergeRank(table, piece, index, index + 2);
  }
  let parts = length;
  const rankAt = (part: number) =>
    part + 2 <= parts
      ? mergeRank(table, piece, starts[part]!, starts[part + 2]!)
      : Number.POSITIVE_INFINITY;
  while (parts > 1) {
    let lowest = Number.POSITIVE_INFINITY;
    let at = -1;
    for (let part = 0; part + 1 < parts; part += 1) {
      if (ranks[part]! < lowest) {
        lowest = ranks[part]!;
        at = part;
      }
    }
    if (at < 0) break;
    starts.copyWithin(at + 1, at + 2, parts + 1);
    ranks.copyWithin(at, at + 1, parts);
    parts -= 1;
    ranks[at] = rankAt(at);
    if (at > 0) ranks[at - 1] = rankAt(at - 1);
  }
  return parts;
}

const encoder = new TextEncoder();
const pieceCounts = new Map<string, number>();

function countPiece(table: RankTable, piece: string): number {
  let count = pieceCounts.get(piece);
  if (count !== undefined) return count;
  const bytes = encoder.encode(piece);
  count = rankOf(table, bytes, 0, bytes.length) >= 0 ? 1 : countMergedParts(table, bytes);
  if (pieceCounts.size >= MAX_CACHED_PIECES) pieceCounts.clear();
  pieceCounts.set(piece, count);
  return count;
}

/** Where gpt-tokenizer finds the next special token; its sticky search only matches at `from`. */
function nextSpecialToken(text: string, from: number): { at: number; token: string } | undefined {
  SPECIAL_TOKEN.lastIndex = from;
  const match = SPECIAL_TOKEN.exec(text);
  return match ? { at: match.index + from, token: match[0] } : undefined;
}

export function countO200kTokens(text: string): number {
  rankTable ??= parseRankTable(readRankTable());
  let count = 0;
  let start = 0;
  for (;;) {
    const special = nextSpecialToken(text, start);
    const end = special?.at ?? text.length;
    const segment = start === 0 && end === text.length ? text : text.slice(start, end);
    for (const [piece] of segment.matchAll(O200K_TOKEN_SPLIT_REGEX)) {
      count += countPiece(rankTable, piece);
    }
    if (!special) return count;
    count += 1;
    start = special.at + special.token.length;
  }
}
