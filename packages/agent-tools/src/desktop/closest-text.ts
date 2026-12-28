import { readFile, stat } from 'node:fs/promises';
import { isSensitiveSearchRoot } from './local-sensitive.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINES = 40;
const MAX_CHARS = 4000;
/** Lines by which the remembered passage may be off. */
const MAX_SHIFT = 3;
/** Below this share of matching lines the passage is probably another one. */
const MIN_MATCH = 0.4;

/**
 * After an edit whose old text is not in the file, the model usually has to read the file again
 * and guess what was different. Showing the passage it most likely meant saves that round trip.
 */
export async function closestTextHint(path: string, wanted: string): Promise<string> {
  try {
    if (await isSensitiveSearchRoot(path)) return '';
    if ((await stat(path)).size > MAX_FILE_BYTES) return '';
    const found = findClosestText(await readFile(path, 'utf8'), wanted);
    if (!found) return '';
    return `\n\nClosest text in the file, from line ${found.startLine}:\n${found.text}`;
  } catch {
    return '';
  }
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
  if (!best || best.support < counted * MIN_MATCH) return undefined;

  const length = Math.min(wantedLines.length + 1, MAX_LINES);
  const text = lines.slice(best.start, best.start + length).join('\n');
  return { startLine: best.start + 1, text: text.slice(0, MAX_CHARS) };
}

/** Indentation, spacing and quotes are what models get wrong; a lone bracket identifies nothing. */
function comparable(line: string): string {
  const key = line.replace(/\s+/gu, '').replace(/[‘’“”"]/gu, "'");
  return /[\p{L}\p{N}]/u.test(key) ? key : '';
}
