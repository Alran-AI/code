/** Durable plugin identity shared by Composer history and Runtime selection. */
export function buildPluginId(name: string, source: 'official' | 'local'): string {
  return `${name.trim()}@${source}`;
}

export interface PluginMention {
  readonly pluginId: string;
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

export function serializePluginMention(pluginId: string, label: string): string {
  const name = label
    .replace(/^@/u, '')
    .replace(/[\[\]\r\n\\]/gu, ' ')
    .slice(0, 256);
  return `[@${name}](plugin://${encodeURIComponent(pluginId)})`;
}

export interface AtMention {
  /** Mention text after `@`, with trailing sentence punctuation stripped. */
  readonly name: string;
  /** Index of `@`. */
  readonly start: number;
  /** Index just past the last name character (excludes trailing punctuation). */
  readonly end: number;
}

const MENTION_BOUNDARY_CHARS = new Set(['(', '[', '{', '"', "'", '`']);
const TRAILING_MENTION_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', ')']);

function isMentionBoundaryBefore(text: string, index: number): boolean {
  if (index === 0) return true;
  const before = text[index - 1]!;
  return /\s/u.test(before) || MENTION_BOUNDARY_CHARS.has(before);
}

/**
 * Strip trailing sentence punctuation from a raw `@name` token.
 * Internal characters are preserved, so `@docs/guide.md` keeps its dot and
 * `@agent.name` keeps its internal dot; only a trailing run goes. A `)`
 * is stripped only when unbalanced, so `@foo(bar)` stays intact while
 * `(@agent)` yields `agent`.
 */
export function stripTrailingMentionPunctuation(token: string): string {
  let end = token.length;
  while (end > 0) {
    const last = token[end - 1]!;
    if (!TRAILING_MENTION_PUNCTUATION.has(last)) break;
    if (last === ')') {
      const open = token.slice(0, end).split('(').length - 1;
      const close = token.slice(0, end).split(')').length - 1;
      if (close <= open) break;
    }
    end--;
  }
  return token.slice(0, end);
}

/**
 * Parse plain `@name` / `@path` mentions (agent names, plugin/file refs) in
 * free text. Trailing sentence punctuation (`@agent-name.`, `@file.md,`,
 * `(@agent)`) is not part of the name, mirroring Claude Code 2.1.339.
 * Emails (`a@b.com`) and `@@` escapes are not mentions.
 */
export function parseAtMentions(text: string): AtMention[] {
  const result: AtMention[] = [];
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf('@', searchFrom);
    if (start === -1) break;
    searchFrom = start + 1;
    if (!isMentionBoundaryBefore(text, start)) continue;
    // `@@name` is an escaped literal, never a mention.
    if (text[start + 1] === '@') continue;
    let tokenEnd = start + 1;
    while (tokenEnd < text.length) {
      const ch = text[tokenEnd]!;
      if (/\s/u.test(ch) || ch === '"' || ch === "'" || ch === '`') break;
      tokenEnd++;
    }
    const name = stripTrailingMentionPunctuation(text.slice(start + 1, tokenEnd));
    if (!name || !/[^\s@]/u.test(name) || name.startsWith('@')) continue;
    result.push({ name, start, end: start + 1 + name.length });
  }
  return result;
}

/** Linked references also work in exec and ACP text inputs. Display names never select identity. */
export function parsePluginMentions(text: string): PluginMention[] {
  const result: PluginMention[] = [];
  for (const match of text.matchAll(/\[@([^\]\r\n]{1,256})\]\(plugin:\/\/([^\s()]{1,768})\)/gu)) {
    let pluginId: string;
    try {
      pluginId = decodeURIComponent(match[2]!);
    } catch {
      continue;
    }
    if (!pluginId || pluginId.length > 512 || /[\u0000-\u001f\u007f]/u.test(pluginId)) continue;
    result.push({
      pluginId,
      label: `@${match[1]}`,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return result;
}
