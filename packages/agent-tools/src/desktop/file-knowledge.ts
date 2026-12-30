import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { ToolResult } from '@alran/agent-core/tools';

/**
 * What a session has seen of the files it works on, so that `write` does not replace what the
 * model does not know.
 *
 * It remembers contents, not paths: "the model has seen all of this content". So a file that was
 * moved is still known, one that was changed by anybody is not, and one that was changed back is
 * known again. It lives in memory only. After a restart a file has to be read once more, which is
 * also right for the model.
 */
export class FileKnowledge {
  /** Files that this session broke and has not mended yet, see `describeBrokenSyntax`. */
  readonly broken = new Set<string>();
  private readonly complete = new Set<string>();
  private readonly partial = new Map<string, PartialView>();
  /** Contents that `read` can only show converted or in extracts: PDFs, notebooks, pictures, videos. */
  private readonly converted = new Set<string>();
  /** Only to tell "changed since you read it" from "never read". */
  private readonly lastSeen = new Set<string>();

  /** Everything in the file as it is now is known: the session wrote it or was shown all of it. */
  async learnAll(path: string): Promise<void> {
    const id = (await inspect(path))?.id;
    if (id === undefined) return;
    this.lastSeen.add(path);
    this.partial.delete(id);
    this.complete.add(id);
  }

  /** The session was shown these lines (counted from 1, both ends included). */
  async learnLines(path: string, shown: readonly Range[]): Promise<void> {
    const file = await inspect(path);
    if (file?.id === undefined || shown.length === 0) return;
    const { id, lines } = file;
    this.lastSeen.add(path);
    if (this.complete.has(id)) return;
    const ranges = merge([
      ...(this.partial.get(id)?.ranges ?? []),
      ...shown.map(([from, to]): Range => [from, Math.min(to, lines)]),
    ]);
    if (ranges.length === 1 && ranges[0]![0] <= 1 && ranges[0]![1] >= lines) {
      this.partial.delete(id);
      this.complete.add(id);
    } else {
      this.partial.set(id, { ranges, total: lines });
    }
  }

  /** The session has seen something of the file, but not what is really in it. */
  async learnConverted(path: string): Promise<void> {
    const id = (await inspect(path))?.id;
    if (id !== undefined) this.converted.add(id);
  }

  async knowsAll(path: string): Promise<boolean> {
    const id = (await inspect(path))?.id;
    return id !== undefined && this.complete.has(id);
  }

  /** Why the file must not be replaced yet, and what to do instead; undefined when it may be. */
  async refuseOverwrite(path: string, shownPath: string, next: string): Promise<string | undefined> {
    const file = await inspect(path);
    // An empty file has nothing to lose, and the same content again changes nothing.
    if (!file || file.size === 0) return undefined;
    if (file.id === undefined) {
      return `Nothing was written: ${shownPath} exists and is too large to tell what a complete rewrite would lose. Change parts of it with \`edit\`. If all of it is really meant to be replaced, remove it with \`rm\` first.`;
    }
    if (this.complete.has(file.id)) return undefined;
    if (file.id === hash(Buffer.from(next, 'utf8'))) return undefined;

    if (file.binary || this.converted.has(file.id)) {
      return `Nothing was written: ${shownPath} exists and is not a plain text file, so \`read\` does not show all that is in it. If it is really meant to be replaced, remove it with \`rm\` first.`;
    }
    const seen = this.partial.get(file.id);
    if (seen) {
      const [firstGap] = gaps(seen);
      return (
        `Nothing was written: you have seen only lines ${seen.ranges.map(showRange).join(', ')} of ${seen.total} in ${shownPath}, and a complete rewrite would lose the rest. ` +
        `Change parts of it with \`edit\`, or \`read\` the missing lines first (offset=${firstGap}).`
      );
    }
    if (this.lastSeen.has(path)) {
      return `Nothing was written: ${shownPath} has changed on disk since you last saw it. \`read\` it again, then use \`edit\`, or \`write\` if you still want to replace all of it.`;
    }
    return `Nothing was written: ${shownPath} already exists and you have not read it. \`read\` it first, then use \`edit\`, or \`write\` if you want to replace all of it.`;
  }
}

type Range = readonly [from: number, to: number];

interface PartialView {
  readonly ranges: readonly Range[];
  readonly total: number;
}

const LINE_BREAK = 0x0a;
const BINARY_SAMPLE_BYTES = 4096;
/**
 * Larger files are not recognized, so nothing in them ever counts as known. Their size and time would
 * not tell two contents apart, and hashing them would delay every `read` of a few lines.
 */
const MAX_HASHED_BYTES = 16 * 1024 * 1024;
const MAX_SESSIONS = 200;

const sessions = new Map<string, FileKnowledge>();

export function fileKnowledgeOf(sessionId: string): FileKnowledge {
  const known = sessions.get(sessionId) ?? new FileKnowledge();
  // Most recently used last, so that the first one is the one to forget.
  sessions.delete(sessionId);
  sessions.set(sessionId, known);
  const [oldest] = sessions.keys();
  if (sessions.size > MAX_SESSIONS && oldest !== undefined) sessions.delete(oldest);
  return known;
}

/** Records what a successful `read` showed of a file. */
export async function learnFromRead(
  knowledge: FileKnowledge,
  path: string,
  result: ToolResult,
): Promise<void> {
  if (result.isError) return;
  const { details } = result;
  const file = details?.textFile as
    | { startLine?: unknown; numLines?: unknown }
    | undefined;
  // PDFs, notebooks, pictures and videos have no lines. A video may even have been left out.
  if (!file) return knowledge.learnConverted(path);
  const { startLine, numLines } = file;
  if (typeof startLine !== 'number' || typeof numLines !== 'number') return;
  const next = details?.desktop_output_truncation === undefined ? undefined : details.next_offset;
  const last = typeof next === 'number' ? next - 1 : startLine + numLines - 1;
  const cut = Array.isArray(details?.line_truncations) ? (details.line_truncations as number[]) : [];
  const shown: Range[] = [];
  let from = startLine;
  for (const line of [...cut.filter((number) => number <= last), last + 1]) {
    if (line > from) shown.push([from, line - 1]);
    from = line + 1;
  }
  await knowledge.learnLines(path, shown);
}

interface FileState {
  /** The same for the same content, wherever it is. Undefined when the file is too large to tell. */
  readonly id: string | undefined;
  readonly size: number;
  /** As an editor counts them: a line break at the end does not start another line. */
  readonly lines: number;
  readonly binary: boolean;
}

/** Undefined for what is not there or not readable: then the tool itself has the better error. */
async function inspect(path: string): Promise<FileState | undefined> {
  try {
    const { size } = await stat(path);
    if (size > MAX_HASHED_BYTES) return { id: undefined, size, lines: 0, binary: false };
    const content = await readFile(path);
    let lines = content.length > 0 && content.at(-1) !== LINE_BREAK ? 1 : 0;
    for (let at = content.indexOf(LINE_BREAK); at >= 0; at = content.indexOf(LINE_BREAK, at + 1)) {
      lines += 1;
    }
    return {
      id: hash(content),
      size: content.length,
      lines,
      binary: content.subarray(0, BINARY_SAMPLE_BYTES).includes(0),
    };
  } catch {
    return undefined;
  }
}

function hash(content: Buffer): string {
  return createHash('sha256').update(content).digest('base64');
}

function merge(ranges: readonly Range[]): readonly Range[] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...ranges].sort((left, right) => left[0] - right[0])) {
    const previous = merged.at(-1);
    if (previous && from <= previous[1] + 1) previous[1] = Math.max(previous[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** The first line of each part that was not shown. */
function gaps({ ranges, total }: PartialView): readonly number[] {
  const starts = [1, ...ranges.map(([, to]) => to + 1)];
  return starts.filter(
    (line) => line <= total && !ranges.some(([from, to]) => line >= from && line <= to),
  );
}

function showRange([from, to]: Range): string {
  return from === to ? String(from) : `${from}-${to}`;
}
