/**
 * read-postprocess.ts — model-facing formatting for `read` text output,
 * applied by the desktop / cloud wrappers on top of the pi read engine.
 *
 * Why (design: `.harness/docs/design/tools-optimize/read-tool-optimization.md`
 * §2.3):
 *
 * - Line numbers (①): the pi engine returns raw file text. Without visible
 *   numbers the model has to count lines itself, and `file:line` references
 *   drift. The format is `N<TAB>line`, without padding. The former
 *   `     N→line` made a source file 47 to 49% larger in tokens (o200k_base),
 *   this one 14 to 15%.
 *
 * - Long-line truncation (⑤): a single minified/JSON line can eat the whole
 *   50KB byte budget (or trigger pi's empty `firstLineExceedsLimit` reply),
 *   crowding out every other line. Truncating individual lines at 2000
 *   chars (OpenCode/Kimi convention) keeps the rest of the file readable.
 *
 * - Empty file reminder: an empty tool result is a known model-confuser;
 *   reference CLI replaces it with an explicit `<system-reminder>` warning.
 *   We do the same at the wrapper level.
 *
 * Deviation from reference CLI, on purpose: cc normalizes CRLF→LF (and strips
 * the BOM) inside its own file reader, so it can split on /\r?\n/. Our
 * content comes from pi verbatim and must stay byte-identical to the file —
 * the model copies these lines into `edit.oldText`. We therefore split on
 * '\n' only; a trailing '\r' stays inside the numbered line content.
 */

import { READ_MAX_LINE_CHARS } from './read-contract.js';

// Re-export the contract for existing read post-processing consumers.
export { READ_MAX_LINE_CHARS } from './read-contract.js';

export const READ_LINE_TRUNCATED_SUFFIX = '... (line truncated)';

/** Copied from reference CLI FileReadTool mapToolResultToToolResultBlockParam. */
export const READ_EMPTY_FILE_REMINDER =
  '<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>';

/**
 * Puts the line number before each line, counted from `startLine`. Values <= 0 mean 1, as in the
 * pi engine: models still send `offset=0`.
 *
 * A trailing newline gets no number: `"a\n"` is a file of one line, and a number after it would
 * invent a second one.
 */
export function addLineNumbers(content: string, startLine = 1): string {
  if (!content) return content;
  const base = startLine > 0 ? startLine : 1;
  const endsWithNewline = content.endsWith('\n');
  const body = endsWithNewline ? content.slice(0, -1) : content;
  const numbered = body
    .split('\n')
    .map((line, index) => `${base + index}\t${line}`)
    .join('\n');
  return endsWithNewline ? `${numbered}\n` : numbered;
}

/** Inverse of addLineNumbers for one line. Also takes the `N→` that `read` wrote until 1.7. */
export function stripLineNumberPrefix(line: string): string {
  const match = line.match(/^\s*\d+[→\t](.*)$/);
  return match?.[1] ?? line;
}

/** A block copied from read output: its text without the numbers, and the number it starts with. */
export interface NumberedBlock {
  readonly text: string;
  readonly first: number;
}

/**
 * Recognizes a block that was copied from read output with its line numbers: every line has a
 * `N<TAB>` (or `N→`) prefix, and the numbers follow each other. Anything else is not read-shaped and
 * gives null, such as a table whose first column happens to be a number.
 *
 * Only for a retry after an exact match failed, so content that looks numbered can still be matched
 * as it is.
 */
export function readNumberedBlock(text: string): NumberedBlock | null {
  const lines = text.split('\n');
  let first: number | undefined;
  const stripped: string[] = [];
  for (const [index, line] of lines.entries()) {
    // Copied empty lines, and the end of a block with a final newline, may have lost their number.
    const match = /^\s*(\d+)[→\t](.*)$/u.exec(line);
    if (!match && line !== '') return null;
    if (match) {
      first ??= Number(match[1]) - index;
      if (first < 1 || Number(match[1]) !== first + index) return null;
    }
    stripped.push(match?.[2] ?? '');
  }
  return first === undefined ? null : { text: stripped.join('\n'), first };
}

export interface LongLineTruncationResult {
  text: string;
  /** Absolute (1-indexed) line numbers that were truncated. */
  truncatedLines: number[];
}

/**
 * Truncate individual lines longer than `maxChars` characters (code points,
 * not bytes — a cut must not split a surrogate pair) and record which
 * absolute line numbers were affected (Kimi-style reporting, so the model
 * knows the file content is longer than what it sees).
 */
export function truncateLongLines(
  content: string,
  maxChars: number = READ_MAX_LINE_CHARS,
  startLine = 1,
): LongLineTruncationResult {
  if (!content) return { text: content, truncatedLines: [] };
  const base = startLine > 0 ? startLine : 1;
  const truncatedLines: number[] = [];
  const lines = content.split('\n').map((line, index) => {
    if (line.length <= maxChars) return line;
    // Cheap length pre-check above uses UTF-16 units; only pay the code
    // point split for suspicious lines.
    const points = Array.from(line);
    if (points.length <= maxChars) return line;
    truncatedLines.push(base + index);
    return points.slice(0, maxChars).join('') + READ_LINE_TRUNCATED_SUFFIX;
  });
  return { text: lines.join('\n'), truncatedLines };
}

/**
 * Matches the three continuation notices pi's read engine appends
 * (third_party/pi-mono .../core/tools/read.ts:312/314/321):
 *   `\n\n[Showing lines X-Y of N. Use offset=Z to continue.]`
 *   `\n\n[Showing lines X-Y of N (50.0 KB limit). Use offset=Z to continue.]`
 *   `\n\n[N more lines in file. Use offset=Z to continue.]`
 * Locked by unit tests that run the real pi tool — if an upstream sync
 * changes the wording, the tests break loudly instead of the notice being
 * silently line-numbered. If no notice matches, the whole text is numbered
 * (safe degradation).
 */
const PI_READ_TAIL_NOTICE =
  /\n\n\[(?:Showing lines \d+-\d+ of \d+|\d+ more lines in file\.)[^\n]*\]$/;

export interface PostprocessPiReadTextResult {
  text: string;
  /** Absolute (1-indexed) line numbers truncated by the long-line guard. */
  truncatedLines: number[];
}

/**
 * Full text pipeline: split off pi's trailing continuation notice, truncate
 * over-long lines, add line numbers (truncation first — the 2000-char cap
 * applies to file content, not to the number prefix), then re-attach the
 * notice verbatim (never numbered).
 *
 * Empty body (empty file) returns the reference CLI system-reminder instead
 * of an empty string.
 */
export function postprocessPiReadText(
  outputText: string,
  /** maxLineChars: per-line cap, READ_MAX_LINE_CHARS unless a caller (a PTC child) lifts it. */
  opts: { offset?: number; maxLineChars?: number } = {},
): PostprocessPiReadTextResult {
  if (outputText === '') {
    return { text: READ_EMPTY_FILE_REMINDER, truncatedLines: [] };
  }

  const noticeMatch = outputText.match(PI_READ_TAIL_NOTICE);
  const notice = noticeMatch ? noticeMatch[0] : '';
  const body = notice ? outputText.slice(0, -notice.length) : outputText;

  const startLine = opts.offset !== undefined && opts.offset > 0 ? opts.offset : 1;
  const { text: truncatedBody, truncatedLines } = truncateLongLines(
    body,
    opts.maxLineChars ?? READ_MAX_LINE_CHARS,
    startLine,
  );
  return {
    text: addLineNumbers(truncatedBody, startLine) + notice,
    truncatedLines,
  };
}
