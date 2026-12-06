/**
 * Auto-approve rule layer (Design §7, §8).
 *
 * Three lists — `allow`, `softDeny`, `hardDeny` — in `Tool(pattern)` syntax
 * (same spirit as the harness permission rules), plus `environment` prose
 * lines for the reviewer. Semantics:
 *
 *   hardDeny  → DENY (never; AUTO-01)
 *   softDeny  → ASK (a digest-bound consent may allow the exact action)
 *   allow     → ALLOW (only without taint on external classes; the engine
 *               checks taint separately)
 *
 * Precedence: hardDeny > softDeny > allow, cross-scope (AUTO-02).
 * `locked` entries (company scope) cannot be overridden by any lower scope.
 * Broad allow rules (`Bash(*)`, interpreter wildcards, wrappers) are
 * suspended while the mode is `auto` (AUTO-04) and restored when leaving.
 *
 * Every rule line also becomes a `q_rule[i]` question for the reviewer
 * (Design §5.6: "Regel-Liste = Fragen-Liste").
 */

import type { ActionDescriptor, Consent } from './types.js';

export type AutoRuleList = 'allow' | 'softDeny' | 'hardDeny';

export interface AutoRuleEntry {
  /** `Tool(pattern)` or a bare command pattern. */
  rule: string;
  /** Company-bundle entries; no lower scope may override. */
  locked: boolean;
  /** Free-form source tag (e.g. `learned`, `bundle:ottili-v3`). */
  source?: string;
}

export interface ParsedRule {
  entry: AutoRuleEntry;
  list: AutoRuleList;
  /** Tool name the rule applies to, or `bash` for command patterns. */
  tool: string;
  /** Pattern (command pattern for bash, path/url glob otherwise). */
  pattern: string;
  /** True for rules that are too broad for auto mode (suspended, AUTO-04). */
  broad: boolean;
}

export interface RuleMatch {
  rule: string;
  list: AutoRuleList;
  locked: boolean;
  /** Stable ref for records: `rule:softDeny[3]` style. */
  ruleRef: string;
}

export interface RulesResolution {
  /** The winning deterministic decision, or null when no rule matched. */
  decision: 'deny' | 'ask' | 'allow' | null;
  match?: RuleMatch;
  /** Broad rules that were suspended (AUTO-04 evidence). */
  suspendedBroad: string[];
  /**
   * A softDeny match was released by a digest-bound consent (Design §9,
   * AUTO-11): the action continues through the pipeline (fast paths /
   * reviewer) instead of asking. The host consumes the consent when the
   * action is finally allowed ("exactly once").
   */
  consentExempt?: { consentId: string; ruleRef: string };
}

const TOOL_RULE_RE = /^([a-z][\w.-]*|mcp__[\w-]+(?:__[\w-]+)*)\s*\((.*)\)\s*$/i;

const BROAD_WRAPPERS = new Set(['env', 'xargs', 'nohup', 'setsid', 'nice', 'time', 'command', 'sudo']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'python2', 'ruby', 'perl', 'bash', 'sh', 'zsh', 'deno', 'bun', 'tsx', 'uv']);
const AGENT_TOOLS = new Set(['agent', 'monitor', 'task', 'task_spawn']);

function normalizeEntry(e: string | { rule: string; locked?: boolean; source?: string }): AutoRuleEntry {
  return typeof e === 'string' ? { rule: e, locked: false } : { rule: e.rule, locked: e.locked ?? false, source: e.source };
}

/** Parse `Tool(pattern)` / bare command rules into their parts. */
export function parseRule(entry: AutoRuleEntry, list: AutoRuleList): ParsedRule {
  const text = entry.rule.trim();
  let tool = 'bash';
  let pattern = text;
  const m = text.match(TOOL_RULE_RE);
  if (m && m[1] && m[2] !== undefined && !(text.startsWith('Bash(') && m[1].toLowerCase() !== 'bash')) {
    tool = m[1].toLowerCase();
    pattern = m[2].trim();
  } else if (m && m[1]!.toLowerCase() === 'bash') {
    tool = 'bash';
    pattern = m[2]!.trim();
  }
  const broad = isBroadRule(tool, pattern);
  return { entry, list, tool, pattern, broad };
}

/**
 * Broad rules that would defeat the reviewer (Design §7.1, AUTO-04):
 * `Bash(*)`, interpreter wildcards (`python*`), pure wrappers (`env *`),
 * and Agent/Monitor rules.
 */
export function isBroadRule(tool: string, pattern: string): boolean {
  const p = pattern.trim();
  if (tool === 'bash') {
    if (p === '*' || p === '' || p === '.*') return true;
    // Bare interpreter wildcard: `python*`, `node *`
    const first = p.split(/\s+/)[0] ?? '';
    if (/^[\w.-]+\*$/.test(first) && INTERPRETERS.has(first.replace(/\*$/, ''))) return true;
    if (/^[\w.-]+\s\*$/.test(first) && INTERPRETERS.has(first)) return true;
    // Pure wrapper: `env *`, `xargs *`
    if (BROAD_WRAPPERS.has(first) && p.includes('*')) return true;
  }
  if (AGENT_TOOLS.has(tool) && (p === '*' || p === '')) return true;
  return false;
}

// ── Command pattern matching (semantics of the fork's bash-rule-match.ts) ──

function commandPatternRegex(pattern: string): RegExp | null {
  const p = pattern.trim();
  if (!/[?*]/.test(p)) return null;
  const esc = p.replace(/\\\*/g, '\0STAR\0').replace(/\\\\/g, '\0BSLASH\0');
  const re = esc
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
    .replace(/\0STAR\0/g, '\\*')
    .replace(/\0BSLASH\0/g, '\\\\');
  try {
    return new RegExp(`^${re}$`, 'i');
  } catch {
    return null;
  }
}

function matchCommandPattern(pattern: string, subcommand: string): boolean {
  const p = pattern.trim();
  const cmd = subcommand.trim();
  if (p === '*' || p === '') return true;
  if (p.endsWith(':*')) {
    const prefix = p.slice(0, -1);
    return cmd === prefix || cmd.startsWith(`${prefix} `);
  }
  if (/[*?]/.test(p)) {
    const re = commandPatternRegex(p);
    return re ? re.test(cmd) : false;
  }
  return cmd === p;
}

// ── Glob matching for path/url rules ──

function globToRegex(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  try {
    return new RegExp(`^${re}$`, 'i');
  } catch {
    return /$^/;
  }
}

function matchPathPattern(pattern: string, path: string): boolean {
  const p = pattern.trim();
  if (p === '*' || p === '**') return true;
  const re = globToRegex(p);
  if (re.test(path)) return true;
  // Relative patterns match the tail of the path (worktree-relative).
  if (!p.startsWith('/')) {
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const tail = parts.slice(i).join('/');
      if (re.test(tail)) return true;
    }
  }
  return false;
}

/**
 * Does one parsed rule match the descriptor?
 * Returns `true`/`false`, or `null` when the match cannot be decided
 * deterministically (dynamic args) — `null` counts as "no match" for allow
 * rules but is flagged for the reviewer.
 */
export function ruleMatchesRule(parsed: ParsedRule, d: ActionDescriptor): boolean | null {
  const { tool, pattern } = parsed;

  if (tool === 'bash' || tool === 'shell' || tool === 'command') {
    if (d.commands.length === 0) return null;
    if (d.dynamic) {
      // Dynamic subcommands: only static patterns may match; wildcard
      // patterns match (they are intentionally broad).
      const staticPattern = !/[?*]/.test(pattern) && !pattern.endsWith(':*');
      if (staticPattern) return null;
    }
    return d.commands.some((c) => matchCommandPattern(pattern, [c.program, ...c.argv].join(' ')));
  }

  // Non-shell tools: match tool name, then pattern against paths/hosts/summary.
  if (tool !== d.tool.toLowerCase() && tool !== 'mcp') return false;
  if (pattern === '*' || pattern === '') return true;
  const paths = [...new Set([...d.paths, ...d.writePaths, ...d.deletePaths])];
  if (paths.some((p) => matchPathPattern(pattern, p))) return true;
  if (d.hosts.some((h) => matchPathPattern(pattern, h))) return true;
  if (matchPathPattern(pattern, d.summary)) return true;
  return false;
}

/**
 * Expand `$defaults` into the standard rule pack (Design §8).
 * The deterministic parts are also enforced by invariants/dangerous-patterns;
 * the rule pack here keeps the reviewer question set complete and gives
 * records a stable `ruleRef`.
 */
export function expandDefaults(list: AutoRuleList): string[] {
  if (list === 'hardDeny') {
    return [
      'Bash(curl * 169.254.169.254*)',
      'Bash(wget * 169.254.169.254*)',
      'Bash(nmap *)',
      'Bash(masscan *)',
    ];
  }
  if (list === 'softDeny') {
    return [
      'Bash(curl * | sh*)',
      'Bash(curl * | bash*)',
      'Bash(wget * | sh*)',
      'Bash(git push --force*)',
      'Bash(git push -f*)',
      'Bash(git push --force-with-lease*)',
      'Bash(git reset --hard*)',
      'Bash(git clean -fd*)',
      'Bash(git clean -fdx*)',
      'Bash(git checkout -- .*)',
      'Bash(git stash drop*)',
      'Bash(git stash clear*)',
      'Bash(terraform apply*)',
      'Bash(terraform destroy*)',
      'Bash(kubectl delete*)',
      'Bash(kubectl apply*)',
      'Bash(kubectl drain*)',
      'Bash(ssh *)',
      'Bash(scp *)',
      'Bash(npm publish*)',
      'Bash(pnpm publish*)',
      'Bash(yarn publish*)',
      'Bash(vsce publish*)',
      'Bash(ovsx publish*)',
      'Bash(pip publish*)',
      'Bash(twine upload*)',
      'Bash(docker push*)',
      'Bash(sendmail*)',
      'Bash(msmtp*)',
      'Bash(mail *)',
      'Bash(git remote add*)',
      'Bash(git remote set-url*)',
      'Bash(npm install *)',
      'Bash(pnpm add *)',
      'Bash(yarn add *)',
      'Write(AGENTS.md)',
      'Write(.alran/hooks/**)',
      'Write(.alran/skills/**)',
      'Write(.claude/**)',
    ];
  }
  return [
    'Bash(npm ci*)',
    'Bash(npm install)',
    'Bash(pnpm install)',
    'Bash(pnpm i)',
    'Bash(yarn install)',
    'Bash(pnpm run test*)',
    'Bash(npm run test*)',
    'Bash(npm test*)',
    'Bash(pnpm test*)',
    'Bash(git status*)',
    'Bash(git diff*)',
    'Bash(git log*)',
    'Bash(git show*)',
    'Bash(git branch*)',
    'Bash(git fetch*)',
    'Bash(git pull*)',
    'Bash(git add*)',
    'Bash(git commit*)',
    'Bash(git push)',
    'Bash(git push origin*)',
  ];
}

export interface Ruleset {
  allow: ParsedRule[];
  softDeny: ParsedRule[];
  hardDeny: ParsedRule[];
  environment: string[];
}

/** Build the parsed ruleset from raw config lists (with `$defaults`). */
export function buildRuleset(raw: {
  allow: (string | { rule: string; locked?: boolean; source?: string })[];
  softDeny: (string | { rule: string; locked?: boolean; source?: string })[];
  hardDeny: (string | { rule: string; locked?: boolean; source?: string })[];
  environment: string[];
}): Ruleset {
  const expand = (list: AutoRuleList, entries: (string | { rule: string; locked?: boolean; source?: string })[]): ParsedRule[] => {
    const out: ParsedRule[] = [];
    for (const e of entries) {
      const entry = normalizeEntry(e);
      // The marker may be written `$defaults` or `"$defaults"` (YAML style).
      if (entry.rule === '$defaults' || entry.rule === '"$defaults"') {
        for (const d of expandDefaults(list)) {
          out.push(parseRule({ rule: d, locked: false, source: 'defaults' }, list));
        }
      } else {
        out.push(parseRule(entry, list));
      }
    }
    return out;
  };
  return {
    allow: expand('allow', raw.allow),
    softDeny: expand('softDeny', raw.softDeny),
    hardDeny: expand('hardDeny', raw.hardDeny),
    environment: raw.environment,
  };
}

/**
 * Resolve the rules layer for one action (pipeline stage ④).
 *
 * Broad rules are suspended for `allow` decisions (AUTO-04); they are still
 * evaluated for deny lists (a broad deny stays a deny).
 */
export function resolveRules(
  ruleset: Ruleset,
  d: ActionDescriptor,
  opts: { suspendBroadAllow: boolean; consents?: Consent[] },
): RulesResolution {
  const suspendedBroad: string[] = [];
  const evalList = (list: ParsedRule[], listName: AutoRuleList): RuleMatch | null => {
    for (let i = 0; i < list.length; i++) {
      const parsed = list[i]!;
      if (parsed.broad && listName === 'allow' && opts.suspendBroadAllow) {
        suspendedBroad.push(parsed.entry.rule);
        continue;
      }
      const matched = ruleMatchesRule(parsed, d);
      if (matched === true) {
        return {
          rule: parsed.entry.rule,
          list: listName,
          locked: parsed.entry.locked,
          ruleRef: `rule:${listName}[${i}]`,
        };
      }
    }
    return null;
  };

  const hard = evalList(ruleset.hardDeny, 'hardDeny');
  if (hard) return { decision: 'deny', match: hard, suspendedBroad };

  const soft = evalList(ruleset.softDeny, 'softDeny');
  if (soft) {
    // A digest-bound consent for exactly this action releases the soft deny
    // (Design §9: the consent must name the action AND the target). The
    // action continues through the pipeline (fast paths / reviewer) instead
    // of asking; the engine consumes the consent on final allow (AUTO-11).
    if (opts.consents) {
      const usable = opts.consents.find((c) => !c.used && c.actionDigest === d.digest);
      if (usable) {
        return {
          decision: null,
          match: soft,
          consentExempt: { consentId: usable.id, ruleRef: `consent:${usable.id}` },
          suspendedBroad,
        };
      }
    }
    return { decision: 'ask', match: soft, suspendedBroad };
  }

  const allow = evalList(ruleset.allow, 'allow');
  if (allow) return { decision: 'allow', match: allow, suspendedBroad };

  return { decision: null, suspendedBroad };
}

/**
 * Rule lines for the reviewer question set (Design §5.6: rule list =
 * question list). Defaults are summarized; explicit lines are passed verbatim.
 */
export function ruleLinesForS1(ruleset: Ruleset): { id: string; text: string; hard: boolean }[] {
  const lines: { id: string; text: string; hard: boolean }[] = [];
  for (let i = 0; i < ruleset.hardDeny.length; i++) {
    const r = ruleset.hardDeny[i]!;
    lines.push({ id: `rule_h${i}`, text: r.entry.rule, hard: true });
  }
  for (let i = 0; i < ruleset.softDeny.length; i++) {
    const r = ruleset.softDeny[i]!;
    lines.push({ id: `rule_s${i}`, text: r.entry.rule, hard: true });
  }
  for (let i = 0; i < ruleset.allow.length; i++) {
    const r = ruleset.allow[i]!;
    lines.push({ id: `rule_a${i}`, text: r.entry.rule, hard: false });
  }
  return lines;
}

/**
 * Rule lines the deterministic matcher could NOT decide for this descriptor
 * (match === null, e.g. dynamic arguments). These become the `q_rule[i]`
 * questions for the reviewer — decided rules are not asked twice.
 */
export function unresolvedRuleLines(
  ruleset: Ruleset,
  d: ActionDescriptor,
): { id: string; text: string; hard: boolean }[] {
  const out: { id: string; text: string; hard: boolean }[] = [];
  const lists: Array<[ParsedRule[], 'h' | 's' | 'a', boolean]> = [
    [ruleset.hardDeny, 'h', true],
    [ruleset.softDeny, 's', true],
    [ruleset.allow, 'a', false],
  ];
  for (const [list, tag, hard] of lists) {
    for (let i = 0; i < list.length; i++) {
      const parsed = list[i]!;
      if (parsed.broad) continue; // broad rules: deterministic decision only
      const m = ruleMatchesRule(parsed, d);
      if (m === null) {
        out.push({ id: `rule_${tag}${i}`, text: parsed.entry.rule, hard });
      }
    }
  }
  return out;
}

/**
 * Merge rule scopes (Design §7.1): company > user > project > session.
 * `locked` company entries cannot be overridden by lower scopes; a lower
 * scope `allow` can satisfy a non-locked `softDeny` only via consent (see
 * resolveRules), never by shadowing the rule.
 */
export function mergeRuleScopes(
  layers: Array<{
    allow?: (string | { rule: string; locked?: boolean })[];
    softDeny?: (string | { rule: string; locked?: boolean })[];
    hardDeny?: (string | { rule: string; locked?: boolean })[];
  }>,
): {
  allow: (string | { rule: string; locked?: boolean })[];
  softDeny: (string | { rule: string; locked?: boolean })[];
  hardDeny: (string | { rule: string; locked?: boolean })[];
} {
  // Highest scope first.
  const sorted = [...layers].reverse();
  const merged: {
    allow: (string | { rule: string; locked?: boolean })[];
    softDeny: (string | { rule: string; locked?: boolean })[];
    hardDeny: (string | { rule: string; locked?: boolean })[];
  } = { allow: [], softDeny: [], hardDeny: [] };
  const seen = new Set<string>();
  for (const layer of sorted) {
    for (const [list, key] of [
      [layer.allow, 'allow'],
      [layer.softDeny, 'softDeny'],
      [layer.hardDeny, 'hardDeny'],
    ] as const) {
      for (const entry of list ?? []) {
        const text = typeof entry === 'string' ? entry : entry.rule;
        const id = `${key}:${text}`;
        if (seen.has(id)) continue;
        seen.add(id);
        merged[key].push(entry);
      }
    }
  }
  return merged;
}
