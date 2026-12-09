import { access, readFile, writeFile } from 'node:fs/promises';

import type { EditOperations } from '@earendil-works/pi-coding-agent';

import { assertEditableUtf8 } from './edit-encoding.js';

export interface EditCapture {
  readonly path: string;
  readonly originalFile: string;
}

type LineEnding = '\r\n' | '\n';

interface ParsedLine {
  readonly text: string; // line content without its ending
  readonly ending: LineEnding | null; // null only for a final unterminated line
}

/** Split into lines retaining each line's exact ending (CR-only is folded to LF, as pi does). */
function parseLines(content: string): ParsedLine[] {
  if (content === '') return [];
  const lines: ParsedLine[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === '\r' && content[i + 1] === '\n') {
      lines.push({ text: content.slice(start, i), ending: '\r\n' });
      i += 1;
      start = i + 1;
    } else if (ch === '\n' || ch === '\r') {
      // Bare CR counts as LF (pi's normalizeToLF folds it to LF).
      lines.push({ text: content.slice(start, i), ending: '\n' });
      start = i + 1;
    }
  }
  // A trailing segment after the last ending is a final unterminated line;
  // a file ending with an ending produces no extra empty parsed line.
  if (start < content.length) lines.push({ text: content.slice(start), ending: null });
  return lines;
}

function dominantEnding(lines: readonly ParsedLine[]): LineEnding {
  let crlf = 0;
  let lf = 0;
  for (const line of lines) {
    if (line.ending === '\r\n') crlf += 1;
    else if (line.ending === '\n') lf += 1;
  }
  return crlf > lf ? '\r\n' : '\n';
}

/**
 * Re-apply the original per-line endings to content pi already rewrote.
 *
 * Pi normalizes the whole file to LF for matching, then restores a SINGLE
 * detected ending (the first one) over every line — so a mixed CRLF/LF file
 * has every untouched line ending rewritten. At this Alran-owned seam we
 * know the original bytes (captured in `readFile`) and pi's LF-normalized
 * result (passed to `writeFile`). Lines identical (by the LCS alignment
 * below) between original and new keep their original ending byte-for-byte.
 * Changed / inserted lines adopt the ending of the original line they sit
 * at (the replaced region's first line ending), falling back to the file's
 * dominant ending, then LF for a file with no endings at all. A final line
 * that had no ending in the original and is unchanged stays unterminated;
 * a changed final line keeps the original's (absent) terminator unless new
 * content follows it.
 */
export function restoreOriginalLineEndings(
  originalContent: string,
  piContent: string,
): string {
  const hasBom = originalContent.startsWith('\uFEFF');
  const bom = hasBom ? '\uFEFF' : '';
  const origBody = hasBom ? originalContent.slice(1) : originalContent;
  // Pi strips the BOM when restoring, then re-adds it. Its content here may
  // or may not carry the BOM prefix; strip it for comparison and re-add once.
  const piBody = piContent.startsWith('\uFEFF') ? piContent.slice(1) : piContent;

  const origLines = parseLines(origBody);
  const newLines = parseLines(piBody);
  if (origLines.length === 0) return piContent;
  if (normalizedEqual(origBody, piBody)) return piContent;

  const dominant = dominantEnding(origLines);
  const resultEndings: Array<LineEnding | null> = new Array(newLines.length).fill(null);
  const hasAssigned: boolean[] = new Array(newLines.length).fill(false);
  let lastAssigned: LineEnding | null = null;

  const assign = (index: number, ending: LineEnding | null): void => {
    if (hasAssigned[index]) return;
    hasAssigned[index] = true;
    resultEndings[index] = ending;
    if (ending !== null) lastAssigned = ending;
  };

  // Common prefix / suffix (whole-line identity) keeps exact endings.
  let prefix = 0;
  while (
    prefix < origLines.length &&
    prefix < newLines.length &&
    origLines[prefix].text === newLines[prefix].text
  ) {
    assign(prefix, origLines[prefix].ending);
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < origLines.length - prefix &&
    suffix < newLines.length - prefix &&
    origLines[origLines.length - 1 - suffix].text ===
      newLines[newLines.length - 1 - suffix].text
  ) {
    const newIdx = newLines.length - 1 - suffix;
    assign(newIdx, origLines[origLines.length - 1 - suffix].ending);
    suffix += 1;
  }

  const origMid = origLines.slice(prefix, origLines.length - suffix);
  const newMidStart = prefix;
  const newMidEnd = newLines.length - suffix; // exclusive

  if (origMid.length > 0 && newMidEnd > newMidStart) {
    // Changed region: map by relative line position. Identical lines inside
    // the region (LCS) keep their own ending; other new lines adopt the
    // ending of the original line at the same relative position (clamped),
    // i.e. the replaced region's convention — for a 1-line replacement that
    // is exactly that line's ending.
    const origIndexByText = new Map<string, number[]>();
    origMid.forEach((line, idx) => {
      const bucket = origIndexByText.get(line.text);
      if (bucket) bucket.push(idx);
      else origIndexByText.set(line.text, [idx]);
    });
    const usedOrig = new Set<number>();
    for (let n = newMidStart; n < newMidEnd; n++) {
      const rel = n - newMidStart;
      const bucket = origIndexByText.get(newLines[n].text);
      const samePos = bucket?.find((idx) => idx === rel && !usedOrig.has(idx));
      const anyPos = bucket?.find((idx) => !usedOrig.has(idx));
      const matched = samePos ?? anyPos;
      if (matched !== undefined) {
        usedOrig.add(matched);
        assign(n, origMid[matched].ending);
      } else {
        const clamped = Math.min(rel, origMid.length - 1);
        // A changed line that maps to the original's final unterminated line
        // must stay unterminated when it is still the last line, while
        // internal lines of a multi-line replacement take the region ending.
        const isFinalNewLine = n === newLines.length - 1;
        const mappedEnding = origMid[clamped].ending;
        if (isFinalNewLine && mappedEnding === null) {
          assign(n, null);
        } else {
          assign(n, mappedEnding ?? dominant);
        }
      }
    }
  } else if (newMidEnd > newMidStart) {
    // Pure insertion (no original lines replaced): adopt the ending of the
    // preceding line, else the following line, else the dominant ending.
    const preceding = prefix > 0 && hasAssigned[prefix - 1] ? resultEndings[prefix - 1] : null;
    const following =
      newMidEnd < newLines.length ? resultEndings[newMidEnd] : null;
    const chosen = preceding ?? following ?? dominant;
    for (let n = newMidStart; n < newMidEnd; n++) assign(n, chosen);
  }
  // Pure deletion: nothing to assign in the middle region.

  // Any still-unassigned new line (e.g. no original lines at all) gets dominant.
  for (let i = 0; i < newLines.length; i++) {
    if (!hasAssigned[i] && newLines[i].ending !== null) {
      resultEndings[i] = lastAssigned ?? dominant;
    }
  }

  let out = bom;
  for (let i = 0; i < newLines.length; i++) {
    out += newLines[i].text;
    const isLast = i === newLines.length - 1;
    if (!isLast) {
      out += resultEndings[i] ?? dominant;
    } else if (resultEndings[i] !== null) {
      out += resultEndings[i] as LineEnding;
    }
    // Untouched final unterminated line: resultEndings[i] stays null and
    // nothing is appended, preserving the missing trailing ending.
  }
  return out;
}

function normalizedEqual(a: string, b: string): boolean {
  const norm = (s: string): string => {
    const body = s.startsWith('\uFEFF') ? s.slice(1) : s;
    return body.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  };
  return norm(a) === norm(b);
}

/**
 * Captures the exact pre-edit file inside Pi's mutation-queue critical section.
 * The helper is created per execute, so concurrent agents cannot exchange
 * captures even when they edit the same path.
 *
 * `writeFile` also rewrites pi's single-ending restore back to the original
 * per-line endings (see {@link restoreOriginalLineEndings}): pi matches in
 * LF-normalized space (so a `\n` old_string matches CRLF content) but writes
 * every line with the file's first detected ending, which would rewrite
 * every line ending of a mixed CRLF/LF file. Untouched lines keep their
 * exact original bytes here; only lines pi actually changed adopt the
 * replaced region's ending convention.
 */
export function createCapturingEditOperations(): {
  readonly operations: EditOperations;
  takeCapture(absoluteHint: string): EditCapture | undefined;
} {
  const pendingReads = new Map<string, Buffer>();
  const captures = new Map<string, EditCapture>();
  const operations: EditOperations = {
    access,
    async readFile(path) {
      const buffer = await readFile(path);
      assertEditableUtf8(buffer, path);
      pendingReads.set(path, buffer);
      return buffer;
    },
    async writeFile(path, content) {
      const original = pendingReads.get(path);
      const restored = original
        ? restoreOriginalLineEndings(original.toString('utf8'), content)
        : content;
      await writeFile(path, restored, 'utf8');
      if (original) {
        const decoded = original.toString('utf8');
        captures.set(path, {
          path,
          originalFile: decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded,
        });
      }
    },
  };
  return {
    operations,
    takeCapture(absoluteHint) {
      const exact = captures.get(absoluteHint);
      if (exact) return exact;
      if (captures.size !== 1) return undefined;
      return captures.values().next().value as EditCapture | undefined;
    },
  };
}
