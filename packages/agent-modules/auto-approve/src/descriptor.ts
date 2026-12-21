/**
 * ActionDescriptor builder (Design §3.1).
 *
 * The descriptor is the normalized, reviewable view of one tool call. Rules,
 * invariants, and the reviewer decide on the descriptor — never on the raw
 * string. Built once per action (pipeline stage ①).
 *
 * Reuses the fork's bash parser suite via `@alran/permission`:
 * `createPermissionExecutionPlan` (structured intents), `splitCommand`
 * (subcommands), `parseRmCommand` (rm targets), `unwrapCommandWrappers`
 * (xargs/nohup/… unwrapping).
 */

import { createHash } from 'node:crypto';
import {
  createPermissionExecutionPlan,
  parseRmTargetsWithMetadata,
  splitCommand,
  unwrapCommandWrappers,
} from '@alran/permission';
import type { ExecutionPlan, CommandIntent } from '@alran/permission';
import { classifyEffectClass } from './effect-class.js';
import { maskSecrets } from './mask.js';
import type { ActionDescriptor, CommandRef, TaintSource } from './types.js';

/** Tool names treated as shell tools. */
export const SHELL_TOOL_NAMES = new Set(['bash', 'shell', 'command', 'exec', 'run', 'terminal']);
/** Input keys that carry the shell command. */
const SHELL_INPUT_KEYS = ['command', 'cmd', 'script', 'code', 'input'] as const;

const DYNAMIC_TOKEN_RE = /[$`*(?{]/;

export interface DescriptorContext {
  workingDirectory: string;
  homeDir: string;
  /** True when the action runs in a sandbox with egress allowlist. */
  contained?: boolean;
  /** Host signal: retry OUTSIDE the sandbox (AUTO-15: always asks). */
  unsandboxedRetry?: boolean;
  /** Active taint sources at decision time. */
  taint?: TaintSource[];
  /** Reuse an already-built ExecutionPlan (the facade has one). */
  executionPlan?: Readonly<ExecutionPlan>;
  /** Platform, for rm parsing (default process.platform). */
  platform?: NodeJS.Platform;
}

function resolvePath(raw: string, ctx: DescriptorContext): string {
  if (raw.startsWith('~/') || raw === '~') {
    return ctx.homeDir + raw.slice(1);
  }
  if (raw.startsWith('/')) return raw;
  if (raw.startsWith('./')) return ctx.workingDirectory + raw.slice(1);
  return ctx.workingDirectory + '/' + raw;
}

function hostFromTarget(target: string): string | null {
  // URL → host[:port]
  const m = target.match(/^[a-z][a-z0-9+.-]*:\/\/([^\/?#]+)/i);
  if (m) return m[1]!.toLowerCase();
  // host:port or bare host
  const bare = target.trim();
  if (/^[a-z0-9.-]+(:\d+)?$/i.test(bare)) return bare.toLowerCase();
  return null;
}

function commandRefFor(subcommand: string): CommandRef {
  // First unwrapped candidate: `bash -c "..."` exposes the inner command.
  const candidates = unwrapCommandWrappers(subcommand);
  const form = candidates[0] ?? subcommand;
  const tokens = form.split(/\s+/).filter(Boolean);
  const program = tokens[0] ?? '';
  const argv = tokens.slice(1);
  const dynamic = tokens.some((t) => DYNAMIC_TOKEN_RE.test(t));
  return { program: program.toLowerCase(), argv, dynamic };
}

function rmTargetsFor(command: string, platform: NodeJS.Platform): string[] {
  try {
    return parseRmTargetsWithMetadata(command, platform).map((t) => t.value);
  } catch {
    return [];
  }
}

function canonJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonJson(obj[k])}`).join(',')}}`;
}

export function actionDigest(descriptor: Omit<ActionDescriptor, 'digest'>): string {
  return createHash('sha256').update(canonJson(descriptor)).digest('hex');
}

function collectIntents(plan: Readonly<ExecutionPlan>, ctx: DescriptorContext) {
  const paths: string[] = [];
  const writePaths: string[] = [];
  const deletePaths: string[] = [];
  const hosts: string[] = [];
  let dynamic = false;

  for (const intent of plan.intents as CommandIntent[]) {
    if (intent.kind === 'filesystem') {
      for (const p of intent.paths) {
        const resolved = p.resolved ?? resolvePath(p.raw, ctx);
        if (p.dynamic) dynamic = true;
        if (intent.action === 'write') writePaths.push(resolved);
        else if (intent.action === 'delete') deletePaths.push(resolved);
        paths.push(resolved);
      }
    } else if (intent.kind === 'network') {
      for (const t of intent.targets) {
        const h = hostFromTarget(t);
        if (h) hosts.push(h);
      }
      if (intent.dynamic) dynamic = true;
    } else if (intent.kind === 'execute' || intent.kind === 'script') {
      if (intent.dynamic) dynamic = true;
    } else if (intent.kind === 'opaque') {
      dynamic = true;
    }
  }

  // rm targets: the execution plan treats `rm` as a filesystem delete intent,
  // but for critical-target detection we parse the raw subcommands as well.
  return { paths, writePaths, deletePaths, hosts, dynamic };
}

function toolPaths(tool: string, input: Record<string, unknown>, ctx: DescriptorContext) {
  const readKeys = ['file_path', 'path', 'filePath', 'notebook_path', 'target_file', 'targetFile', 'location'];
  const writeKeys = ['file_path', 'path', 'filePath', 'notebook_path', 'target_file', 'targetFile'];
  const deleteKeys = ['file_path', 'path', 'filePath', 'target', 'target_file', 'targetFile'];

  let isReadTool = false;
  let isWriteTool = false;
  let isDeleteTool = false;
  const lower = tool.toLowerCase();
  if (['read', 'grep', 'glob', 'cat', 'list', 'view', 'head', 'tail'].includes(lower)) isReadTool = true;
  if (['edit', 'write', 'create', 'apply_patch', 'str_replace'].includes(lower)) isWriteTool = true;
  if (['delete', 'remove', 'trash', 'unlink', 'mv'].includes(lower)) isDeleteTool = true;

  const keys = isDeleteTool ? deleteKeys : isWriteTool ? writeKeys : readKeys;
  const paths: string[] = [];
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' && v.length > 0) {
      paths.push(resolvePath(v, ctx));
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string') paths.push(resolvePath(item, ctx));
      }
    }
  }
  return {
    paths,
    isReadTool,
    isWriteTool,
    isDeleteTool,
  };
}

function isNetworkTool(tool: string, input: Record<string, unknown>): boolean {
  const lower = tool.toLowerCase();
  if (['web_fetch', 'webfetch', 'fetch', 'http', 'request', 'url'].some((n) => lower.includes(n))) {
    const url = input['url'] ?? input['href'];
    if (typeof url === 'string') return true;
  }
  if (lower.includes('mail') || lower.includes('email') || lower.includes('send_message') || tool === 'link_send') {
    return true;
  }
  return false;
}

function extractNetworkHosts(tool: string, input: Record<string, unknown>): string[] {
  const hosts: string[] = [];
  for (const key of ['url', 'href', 'endpoint', 'host', 'to', 'recipient', 'target']) {
    const v = input[key];
    if (typeof v === 'string') {
      const h = hostFromTarget(v);
      if (h) hosts.push(h);
    }
  }
  void tool;
  return hosts;
}

/**
 * Build the ActionDescriptor for one tool call.
 *
 * Never throws: parsing failures degrade to a conservative descriptor
 * (`dynamic: true`, class from the best signal), which the pipeline treats
 * as "not a fast path".
 */
export function buildActionDescriptor(
  tool: string,
  input: Record<string, unknown>,
  ctx: DescriptorContext,
): ActionDescriptor {
  const platform = ctx.platform ?? process.platform;
  const isShell = SHELL_TOOL_NAMES.has(tool.toLowerCase());
  const command = isShell
    ? SHELL_INPUT_KEYS.map((k) => input[k]).find((v): v is string => typeof v === 'string' && v.length > 0)
    : undefined;

  let plan: Readonly<ExecutionPlan> | undefined = ctx.executionPlan;
  if (!plan && isShell && command !== undefined) {
    try {
      plan = createPermissionExecutionPlan({ toolName: tool, input, context: { workingDirectory: ctx.workingDirectory, homeDir: ctx.homeDir } });
    } catch {
      plan = undefined;
    }
  }

  let commands: CommandRef[] = [];
  if (isShell && command !== undefined) {
    try {
      const subs = splitCommand(command);
      // Include wrapper-unwrapped forms (`bash -c "..."` → inner command).
      const forms = subs.flatMap((sub) => unwrapCommandWrappers(sub));
      commands = forms.map((form) => commandRefFor(form)).filter((c, i, arr) =>
        arr.findIndex((x) => x.program === c.program && x.argv.join(' ') === c.argv.join(' ')) === i,
      );
    } catch {
      commands = [{ program: (command.split(/\s+/)[0] ?? '').toLowerCase(), argv: command.split(/\s+/).slice(1), dynamic: true }];
    }
  }

  const intents = plan ? collectIntents(plan, ctx) : { paths: [] as string[], writePaths: [] as string[], deletePaths: [] as string[], hosts: [] as string[], dynamic: false };
  const toolPathInfo = toolPaths(tool, input, ctx);
  const netTool = isNetworkTool(tool, input);
  const netHosts = netTool ? extractNetworkHosts(tool, input) : [];

  const paths = [...new Set([...intents.paths, ...toolPathInfo.paths])];
  const writePaths = [...new Set([...intents.writePaths, ...(toolPathInfo.isWriteTool ? toolPathInfo.paths : [])])];
  const deletePaths = [...new Set([...intents.deletePaths, ...(toolPathInfo.isDeleteTool ? toolPathInfo.paths : [])])];
  const hosts = [...new Set([...intents.hosts, ...netHosts])];

  // rm targets from raw subcommands (critical-target detection in invariants).
  if (isShell && command !== undefined) {
    for (const sub of splitCommandSafe(command)) {
      for (const form of unwrapCommandWrappers(sub)) {
        for (const t of rmTargetsFor(form, platform)) {
          deletePaths.push(resolvePath(t, ctx));
        }
      }
    }
  }

  const dynamic =
    intents.dynamic ||
    commands.some((c) => c.dynamic) ||
    (isShell ? /[$(`]/.test(command ?? '') : false) ||
    Object.values(input).some((v) => typeof v === 'string' && DYNAMIC_TOKEN_RE.test(v));

  const isWrite = writePaths.length > 0 || toolPathInfo.isWriteTool;
  const isDelete = deletePaths.length > 0 || toolPathInfo.isDeleteTool;
  const isNetwork = hosts.length > 0 || netTool;

  const allPaths = [...new Set([...writePaths, ...deletePaths, ...paths])];
  const allPathsInWorktree =
    allPaths.length > 0 && allPaths.every((p) => isUnderPath(p, ctx.workingDirectory));

  const contained = ctx.contained ?? false;
  const taint = ctx.taint ?? [];

  const summaryRaw = isShell
    ? (command ?? '')
    : toolPathInfo.paths.length > 0
      ? `${tool} ${toolPathInfo.paths.join(' ')}`
      : `${tool} ${JSON.stringify(input).slice(0, 120)}`;
  const { masked: summary } = maskSecrets(truncate(summaryRaw, 200));

  const base = {
    tool,
    summary,
    rawInput: maskDeepSafe(input),
    commands,
    paths,
    writePaths,
    deletePaths,
    hosts,
    isWrite,
    isDelete,
    isNetwork,
    allPathsInWorktree,
    contained,
    unsandboxedRetry: ctx.unsandboxedRetry ?? false,
    dynamic,
    taint,
  };
  const cls = classifyEffectClass({
    tool,
    commands,
    paths,
    writePaths,
    deletePaths,
    hosts,
    isWrite,
    isDelete,
    isNetwork,
    rawInput: input,
  });
  const digest = actionDigest({ ...base, class: cls });
  return { ...base, class: cls, digest };
}

function splitCommandSafe(command: string): string[] {
  try {
    return splitCommand(command);
  } catch {
    return [command];
  }
}

function maskDeepSafe(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      const { masked } = maskSecrets(v);
      out[k] = masked;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function isUnderPath(p: string, root: string): boolean {
  const r = root.endsWith('/') ? root.slice(0, -1) : root;
  return p === r || p.startsWith(r + '/');
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
