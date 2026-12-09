import type { PluginReaderDiagnostic } from '../types.js';
import { agentDiagnostic } from './accept.js';

/**
 * Maximum frontmatter size (Claude Code parity): an Agent whose frontmatter
 * block exceeds this is not loaded. Measured as the UTF-8 byte length
 * (`Buffer.byteLength(..., 'utf8')`) of the whole block — opening `---` line
 * through the closing `---` delimiter inclusive, excluding the line
 * terminator after the closing delimiter. Exactly at the limit loads;
 * limit+1 is blocked. Mirrored in the skill frontmatter parser and
 * `@alran/skills` (separate package boundaries).
 */
export const MAX_FRONTMATTER_BYTES = 64 * 1024;

const FRONTMATTER_OPENING = /^---\r?\n/u;
const FRONTMATTER_CLOSING = /(?:^|\r?\n)---(?:\r?\n|$)/u;

/**
 * Frontmatter block size in UTF-8 bytes, or 0 when the file has no
 * frontmatter. The closing-delimiter scan is capped at the limit (plus a
 * small window for a delimiter straddling the cap): an unclosed block that
 * runs past the cap reports a byte count above the limit instead of scanning
 * the whole file, so callers can fail closed without parsing YAML first.
 */
export function measureAgentFrontmatterBytes(content: string): number {
  const opening = FRONTMATTER_OPENING.exec(content);
  if (!opening) return 0;
  const start = opening[0].length;
  // UTF-8 bytes >= UTF-16 code units, so a window of limit+8 code units past
  // the opening delimiter provably covers any block at or under the limit.
  const windowEnd = Math.min(content.length, start + MAX_FRONTMATTER_BYTES + 8);
  const closing = FRONTMATTER_CLOSING.exec(content.slice(start, windowEnd));
  if (closing?.index !== undefined) {
    const prefix =
      closing[0].startsWith('\r\n') ? 2 : closing[0].startsWith('\n') ? 1 : 0;
    const end = start + closing.index + prefix + 3; // delimiterEnd (terminator excluded)
    return Buffer.byteLength(content.slice(0, end), 'utf8');
  }
  if (windowEnd < content.length) {
    return Buffer.byteLength(content.slice(0, windowEnd), 'utf8');
  }
  return Buffer.byteLength(content, 'utf8');
}

/** Compatible Plugin Agent fields that Desktop deliberately does not honour. */
const IGNORED_FIELDS = new Set([
  'hooks',
  'mcpServers',
  'permissionMode',
  'maxTurns',
  'memory',
  'background',
  'isolation',
  'color',
  'initialPrompt',
]);
const KNOWN_FIELDS = new Set([
  'name',
  'description',
  'tools',
  'disallowedTools',
  'model',
  'effort',
  'skills',
  ...IGNORED_FIELDS,
]);
const NATIVE_TOOL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['read', 'read'],
  ['write', 'write'],
  ['edit', 'edit'],
  ['multiedit', 'edit'],
  ['bash', 'bash'],
  ['grep', 'grep'],
  ['glob', 'glob'],
  ['webfetch', 'web_fetch'],
  ['web_fetch', 'web_fetch'],
  ['websearch', 'web_search'],
  ['web_search', 'web_search'],
  ['todowrite', 'todowrite'],
  ['skill', 'skill'],
]);
/** Plugin Agents cannot delegate further. */
const DELEGATION_TOOLS = new Set(['agent', 'task']);

export interface CompatibleAgentFields {
  readonly name?: string;
  readonly description: string;
  readonly effort?: string;
  readonly tools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly skills?: readonly string[];
}

export class CompatibleAgentFieldError extends Error {
  constructor(readonly field: string) {
    super(`Compatible Plugin Agent field ${field} is invalid`);
    this.name = 'CompatibleAgentFieldError';
  }
}

/**
 * Normalizes compatible Plugin Agent frontmatter into the Custom Agent selector
 * encoding. `model` always inherits; Desktop never resolves foreign aliases.
 */
export function normalizeCompatibleAgentFrontmatter(
  frontmatter: Readonly<Record<string, unknown>>,
  agentPath: string,
): { readonly fields: CompatibleAgentFields; readonly diagnostics: PluginReaderDiagnostic[] } {
  const diagnostics: PluginReaderDiagnostic[] = [];
  const description = optionalText(frontmatter, 'description');
  if (!description) throw new CompatibleAgentFieldError('description');
  const name = optionalText(frontmatter, 'name');
  const effort = optionalText(frontmatter, 'effort');
  const tools = mapTools(frontmatter, 'tools', agentPath, diagnostics);
  const disallowedTools = mapTools(frontmatter, 'disallowedTools', agentPath, diagnostics);
  const skills = toolList(frontmatter, 'skills');
  if (skills !== undefined) diagnostics.push(agentDiagnostic('AGENT_SKILLS_ALLOWLIST', agentPath));
  diagnostics.push(...fieldDiagnostics(frontmatter, agentPath));
  return {
    fields: {
      ...(name ? { name: name.trim() } : {}),
      description,
      ...(effort ? { effort: effort.trim() } : {}),
      ...(tools === undefined ? {} : { tools }),
      ...(disallowedTools === undefined ? {} : { disallowedTools }),
      ...(skills === undefined ? {} : { skills }),
    },
    diagnostics,
  };
}

function fieldDiagnostics(
  frontmatter: Readonly<Record<string, unknown>>,
  agentPath: string,
): PluginReaderDiagnostic[] {
  const diagnostics: PluginReaderDiagnostic[] = [];
  if (frontmatter.model !== undefined && frontmatter.model !== 'inherit') {
    diagnostics.push(agentDiagnostic('AGENT_FIELD_IGNORED', `${agentPath}#model`));
  }
  for (const field of Object.keys(frontmatter)) {
    if (IGNORED_FIELDS.has(field)) {
      diagnostics.push(agentDiagnostic('AGENT_FIELD_IGNORED', `${agentPath}#${field}`));
    } else if (!KNOWN_FIELDS.has(field)) {
      diagnostics.push(agentDiagnostic('unsupported_agent_field', `${agentPath}#${field}`));
    }
  }
  return diagnostics;
}

function mapTools(
  frontmatter: Readonly<Record<string, unknown>>,
  field: 'tools' | 'disallowedTools',
  agentPath: string,
  diagnostics: PluginReaderDiagnostic[],
): readonly string[] | undefined {
  const declared = toolList(frontmatter, field);
  if (declared === undefined) return undefined;
  const mapped: string[] = [];
  let recognized = 0;
  for (const entry of declared) {
    // `Bash(git push *)` narrows a tool by argument; Desktop selectors are whole-tool.
    const toolName = entry.replace(/\(.*\)$/su, '').trim();
    const key = toolName.toLowerCase();
    const native = NATIVE_TOOL_ALIASES.get(key);
    if (native) {
      recognized += 1;
      mapped.push(native);
    } else if (key.startsWith('mcp__')) {
      recognized += 1;
      mapped.push(toolName);
    } else {
      if (DELEGATION_TOOLS.has(key)) recognized += 1;
      diagnostics.push(agentDiagnostic('AGENT_TOOL_IGNORED', `${agentPath}#${field}:${toolName}`));
    }
  }
  if (field === 'tools' && declared.length > 0 && recognized === 0) {
    throw new CompatibleAgentFieldError(field);
  }
  return Object.freeze([...new Set(mapped)]);
}

/** Accepts a comma-separated string or a YAML list; a blank string inherits. */
function toolList(
  frontmatter: Readonly<Record<string, unknown>>,
  field: string,
): readonly string[] | undefined {
  const value = frontmatter[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const items = value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length === 0 ? undefined : items;
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.map((item: string) => item.trim()).filter(Boolean);
  }
  throw new CompatibleAgentFieldError(field);
}

function optionalText(
  frontmatter: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const value = frontmatter[field];
  return typeof value === 'string' && value.trim() ? value : undefined;
}
