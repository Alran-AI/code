import { readFile, stat } from 'node:fs/promises';
import { isSensitiveSearchRoot } from './local-sensitive.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINES = 40;
const MAX_CHARS = 4000;
/** Lines by which the remembered passage may be off. */
const MAX_SHIFT = 3;
/** Below this share of matching lines the passage is probably another one. */
const MIN_MATCH = 0.4;

/** Below this the new text could be anywhere by chance. */
const MIN_TELLING_CHARS = 10;
/** Share of common letter pairs from which a single line counts as the one that was meant. */
const MIN_LINE_LIKENESS = 0.6;

/**
 * After an edit whose old text is not in the file, the model usually has to read the file again
 * and guess what was different. Showing what it most likely meant saves that round trip: the new
 * text, if the file has it already, and otherwise the passage nearest to the old one.
 */
export async function closestTextHint(
  path: string,
  wanted: string,
  replacement = '',
): Promise<string> {
  try {
    if (await isSensitiveSearchRoot(path)) return '';
    if ((await stat(path)).size > MAX_FILE_BYTES) return '';
    const content = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
    const present = lineOfOnly(content, replacement.replaceAll('\r\n', '\n'));
    if (present !== undefined) {
      return `\n\nThe file already contains the new text, from line ${present}: the change may be made already.`;
    }
    const found = findClosestText(content, wanted);
    if (!found) return '';
    return `\n\nClosest text in the file, from line ${found.startLine}:\n${found.text}`;
  } catch {
    return '';
  }
}

/** The line where the text starts, if it occurs exactly once and says enough to mean something. */
function lineOfOnly(content: string, text: string): number | undefined {
  if (text.replace(/\s+/gu, '').length < MIN_TELLING_CHARS) return undefined;
  const at = content.indexOf(text);
  if (at < 0 || content.indexOf(text, at + 1) >= 0) return undefined;
  return content.slice(0, at).split('\n').length;
}

export function findClosestText(
  content: string,
  wanted: string,
): { readonly startLine: number; readonly text: string } | undefined {
  const lines = content.split(/\r?\n/u);
  const wantedLines = wanted.replace(/^(?:\s*\n)+|\s+$/gu, '').split(/\r?\n/u);
  const places = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const key = comparable(line);
    if (!key) return;
    const known = places.get(key);
    if (known) known.push(index);
    else places.set(key, [index]);
  });

  // Every line that occurs in both votes for the place where the whole passage would start.
  const votes = new Map<number, number>();
  let counted = 0;
  wantedLines.forEach((line, offset) => {
    const key = comparable(line);
    if (!key) return;
    counted += 1;
    for (const index of places.get(key) ?? []) {
      const start = Math.max(0, index - offset);
      votes.set(start, (votes.get(start) ?? 0) + 1);
    }
  });
  // A line too many or too few in the model's memory moves everything behind it a little.
  const support = (start: number): number => {
    let sum = 0;
    for (let near = start - MAX_SHIFT; near <= start + MAX_SHIFT; near += 1) {
      sum += votes.get(near) ?? 0;
    }
    return sum;
  };
  let best: { readonly start: number; readonly support: number } | undefined;
  for (const start of [...votes.keys()].sort((left, right) => right - left)) {
    const found = support(start);
    if (!best || found > best.support) best = { start, support: found };
  }
  const start =
    best && best.support >= counted * MIN_MATCH ? best.start : startOfAlikeLine(lines, wantedLines);
  if (start === undefined) return undefined;

  const length = Math.min(wantedLines.length + 1, MAX_LINES);
  const text = lines.slice(start, start + length).join('\n');
  return { startLine: start + 1, text: text.slice(0, MAX_CHARS) };
}

/** For a passage in which no line is right as it is: a mistyped name, a forgotten argument. */
function startOfAlikeLine(
  lines: readonly string[],
  wanted: readonly string[],
): number | undefined {
  const keys = wanted.map(comparable);
  const offset = keys.reduce((best, key, index) => (key.length > keys[best]!.length ? index : best), 0);
  const pairs = letterPairs(keys[offset]!);
  if (pairs.size < MIN_TELLING_CHARS / 2) return undefined;
  let best: { readonly index: number; readonly likeness: number } | undefined;
  lines.forEach((line, index) => {
    const other = letterPairs(comparable(line));
    let common = 0;
    for (const pair of other) if (pairs.has(pair)) common += 1;
    const likeness = (2 * common) / (pairs.size + other.size);
    if (likeness > (best?.likeness ?? 0)) best = { index, likeness };
  });
  if (!best || best.likeness < MIN_LINE_LIKENESS) return undefined;
  return Math.max(0, best.index - offset);
}

function letterPairs(text: string): Set<string> {
  const pairs = new Set<string>();
  for (let index = 1; index < text.length; index += 1) pairs.add(text.slice(index - 1, index + 1));
  return pairs;
}

/** Indentation, spacing and quotes are what models get wrong; a lone bracket identifies nothing. */
function comparable(line: string): string {
  const key = line.replace(/\s+/gu, '').replace(/[‘’“”"]/gu, "'");
  return /[\p{L}\p{N}]/u.test(key) ? key : '';
}
