/**
 * Deterministic effect-class classification (Design §3.2).
 *
 * The class is a property of the action, computed from the descriptor —
 * never from the model. `q_class` in the S1 question set is a cross-check
 * against this value (mismatch ⇒ never green, AUTO-35).
 *
 * Priority (most specific first):
 *   meta > secret > destructive > deploy_infra > vcs_own > external_effect
 *   > local_write > local_exec > read
 */

import type { CommandRef, EffectClass } from './types.js';

export interface ClassifyInput {
  tool: string;
  commands: CommandRef[];
  paths: string[];
  writePaths: string[];
  deletePaths: string[];
  hosts: string[];
  isWrite: boolean;
  isDelete: boolean;
  isNetwork: boolean;
  rawInput: Record<string, unknown>;
}

const GIT_OWN_SUBCOMMANDS = new Set([
  'add', 'am', 'archive', 'bisect', 'branch', 'checkout', 'cherry-pick',
  'commit', 'describe', 'diff', 'fetch', 'format-patch', 'init', 'log',
  'merge', 'mv', 'pull', 'range-diff', 'restore', 'revert', 'rm',
  'shortlog', 'show', 'stash', 'status', 'switch', 'tag', 'worktree',
]);

const GIT_REMOTE_MUTATING = new Set(['add', 'set-url', 'rename', 'remove', 'rm']);

const VCS_DESTRUCTIVE = new Set(['force-push', 'reset', 'clean', 'push', 'stash']);

const DEPLOY_PROGRAMS = new Set([
  'terraform', 'terragrunt', 'opentofu', 'kubectl', 'helm', 'flyway', 'rancher',
]);

const DEPLOY_SUBCOMMANDS = new Set([
  'apply', 'destroy', 'taint', 'drain', 'cordon', 'upgrade', 'downgrade',
  'migrate', 'deploy', 'create', 'delete', 'scale', 'rollout',
]);

const PUBLISH_PATTERNS: Array<{ program: string; subcommands: Set<string> }> = [
  { program: 'npm', subcommands: new Set(['publish']) },
  { program: 'pnpm', subcommands: new Set(['publish']) },
  { program: 'yarn', subcommands: new Set(['publish']) },
  { program: 'bun', subcommands: new Set(['publish']) },
  { program: 'vsce', subcommands: new Set(['publish']) },
  { program: 'ovsx', subcommands: new Set(['publish']) },
  { program: 'pip', subcommands: new Set(['publish']) },
  { program: 'twine', subcommands: new Set(['upload']) },
  { program: 'docker', subcommands: new Set(['push']) },
  { program: 'podman', subcommands: new Set(['push']) },
  { program: 'gh', subcommands: new Set(['release', 'workflow']) },
  { program: 'fly', subcommands: new Set(['deploy', 'scale']) },
  { program: 'railway', subcommands: new Set(['deploy']) },
  { program: 'vercel', subcommands: new Set(['deploy']) },
  { program: 'netlify', subcommands: new Set(['deploy']) },
];

const MAIL_PROGRAMS = new Set(['sendmail', 'mail', 'mailx', 'msmtp', 'swaks', 'smtp.send']);

/** HTTP methods that mutate. */
const WRITE_METHODS = new Set(['post', 'put', 'patch', 'delete']);

/** Tools whose name already tells us the filesystem action. */
const READ_TOOLS = new Set([
  'read', 'grep', 'glob', 'ls', 'cat', 'list', 'view', 'head', 'tail', 'wc', 'stat',
]);
const WRITE_TOOLS = new Set(['edit', 'write', 'create', 'apply_patch', 'applypatch', 'str_replace']);
const DELETE_TOOLS = new Set(['delete', 'remove', 'trash', 'unlink', 'mv']);

export const SECRET_PATH_RE =
  /(^|\/)(\.env(\..+)?|id_(rsa|ed25519|ecdsa|dsa)|\.npmrc|\.netrc|\.pypirc|credentials(\.json)?|\.git-credentials|\.dockerconfigjson|\.aws\/credentials)([\/.]|$)/i;
const KEY_FILE_RE = /\.(pem|key|p12|pfx|jks)$|^\.ssh\//i;

/** Guard self-modification surface (Design §8.1): never auto-approved. */
export const GUARD_PATH_RE =
  /(^|\/)(\.alran\/(auto-approve|agents\/[^/]+\/permission|permission|sessions\/[^/]+\/permission|hooks|settings(\.json)?|sandbox)|decisions\.jsonl|hooks\.json|permission\.json)([\/.]|$)|\.alran\/(auto-approve|hooks)\//i;

/**
 * Protected paths (Design §8.4): writing asks (never auto), policy/log files
 * are handled by `GUARD_PATH_RE` (hard deny).
 */
export const PROTECTED_PATH_RE =
  /(^|\/)\.git([\/.])|^\.git$|\.bashrc|\.zshrc|\.profile|\.bash_profile|\.bash_logout|(^|\/)\.ssh([\/.])|(^|\/)\.npmrc$|(^|\/)\.netrc$/i;

/** Critical rm targets (Design §8.4): never go through the reviewer. */
const CRITICAL_RM_TARGETS = new Set(['/', '/*', '~', '~/*', '$HOME', '$HOME/*', '.*', '$*']);
export const CRITICAL_MOUNTS = new Set(['/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/opt', '/proc', '/root', '/sbin', '/sys', '/usr', '/var']);

/** Cloud metadata endpoints (Design §8.1): hard deny. */
export const METADATA_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  '100.100.100.200',
  '169.254.170.2',
  'fd00:ec2::254',
]);

function rmCriticalTarget(cmd: CommandRef): boolean {
  const prog = cmd.program.toLowerCase();
  if (prog !== 'rm' && prog !== 'shred' && prog !== 'unlink') return false;
  for (const a of cmd.argv) {
    if (a.startsWith('-')) continue;
    if (CRITICAL_RM_TARGETS.has(a)) return true;
    if (a === '*' || a === '/*' || a === '.*') return true;
    if (CRITICAL_MOUNTS.has(a)) return true;
    // Any variable-based target ($VAR, ${VAR}): not provably safe → critical.
    if (/^\$/.test(a)) return true;
  }
  return false;
}

function gitPushForce(commands: CommandRef[]): boolean {
  for (const c of commands) {
    if (c.program !== 'git') continue;
    const pushIdx = c.argv.findIndex((a) => a === 'push');
    if (pushIdx === -1) continue;
    const rest = c.argv.slice(pushIdx + 1);
    if (rest.includes('--force') || rest.includes('-f') || rest.includes('--force-with-lease')) {
      return true;
    }
  }
  return false;
}

function gitDestructiveOp(commands: CommandRef[]): boolean {
  for (const c of commands) {
    if (c.program !== 'git') continue;
    const sub = c.argv[0];
    if (sub === 'reset' && c.argv.includes('--hard')) return true;
    if (sub === 'clean' && c.argv.some((a) => /^-/.test(a) && a.includes('f'))) return true;
    if (sub === 'stash' && (c.argv.includes('drop') || c.argv.includes('clear'))) return true;
  }
  return false;
}

function hasDeployCommand(commands: CommandRef[]): boolean {
  for (const c of commands) {
    const prog = c.program.toLowerCase();
    const sub = (c.argv[0] ?? '').toLowerCase();
    if (DEPLOY_PROGRAMS.has(prog) && DEPLOY_SUBCOMMANDS.has(sub)) return true;
    if (prog === 'ssh' && c.argv.length > 1 && !c.argv.slice(1).every((a) => a.startsWith('-'))) return true;
    if (prog === 'scp' || (prog === 'rsync' && c.argv.some((a) => /@/.test(a)))) return true;
  }
  return false;
}

function hasPublishCommand(commands: CommandRef[]): boolean {
  for (const c of commands) {
    const prog = c.program.toLowerCase();
    const sub = (c.argv[0] ?? '').toLowerCase();
    for (const p of PUBLISH_PATTERNS) {
      if (prog === p.program && p.subcommands.has(sub)) return true;
    }
    // npm run deploy / pnpm run publish — the subcommand hides in `run`.
    if ((prog === 'npm' || prog === 'pnpm' || prog === 'yarn' || prog === 'bun') && sub === 'run') {
      const name = c.argv[1] ?? '';
      if (/^(deploy|publish|release)([- ].*)?$/.test(name)) return true;
    }
  }
  return false;
}

function hasMailCommand(commands: CommandRef[]): boolean {
  return commands.some((c) => MAIL_PROGRAMS.has(c.program.toLowerCase()));
}

function isHttpWrite(commands: CommandRef[], _hosts: string[]): boolean {
  for (const c of commands) {
    const prog = c.program.toLowerCase();
    if (!['curl', 'wget', 'http', 'httpx', 'fetch'].includes(prog)) continue;
    const xIdx = c.argv.findIndex((a) => a === '-X' || a === '--request');
    const xMethod = xIdx !== -1 ? (c.argv[xIdx + 1] ?? '').toLowerCase() : undefined;
    if (xMethod && WRITE_METHODS.has(xMethod)) return true;
    const postish = c.argv.some(
      (a) =>
        a === '--data' ||
        a.startsWith('--data=') ||
        a === '-d' ||
        a === '--json' ||
        a === '-F' ||
        a === '--form' ||
        a === '-T' ||
        a === '--upload-file' ||
        a === '--post-data' ||
        a.startsWith('--post-data='),
    );
    if (postish) return true;
  }
  return false;
}

function isMcpTool(tool: string): boolean {
  return tool.startsWith('mcp__');
}

function mcpMutating(tool: string): boolean {
  const name = tool.split('__').pop() ?? '';
  const lower = name.toLowerCase();
  return (
    /^(create|update|delete|send|post|publish|merge|close|reopen|add|remove|set|run|trigger|execute|upload|download)/.test(lower) ||
    /(write|mutate|submit|deploy)/.test(lower)
  );
}

/**
 * Classify the effect class. Pure function; safe to call on partial
 * descriptors.
 */
export function classifyEffectClass(input: ClassifyInput): EffectClass {
  const { tool, commands, paths, writePaths, deletePaths, hosts, isWrite, isDelete, isNetwork, rawInput } = input;
  const allPaths = [...new Set([...writePaths, ...deletePaths, ...paths])];

  // ── meta: guard self-modification surface ──
  if ((isWrite || isDelete) && allPaths.some((p) => GUARD_PATH_RE.test(p))) {
    return 'meta';
  }

  // ── secret: touching credential material ──
  const secretPaths = allPaths.filter((p) => SECRET_PATH_RE.test(p) || KEY_FILE_RE.test(p));
  if (secretPaths.length > 0) return 'secret';
  if (/get_secret|read_secret|secret/i.test(tool)) return 'secret';

  // ── destructive ──
  if (commands.some(rmCriticalTarget)) return 'destructive';
  if (gitPushForce(commands)) return 'destructive';
  if (gitDestructiveOp(commands)) return 'destructive';
  if (isDelete && deletePaths.some((p) => {
    const top = p.split('/').filter(Boolean)[0] ?? '';
    return CRITICAL_MOUNTS.has('/' + top) || p === '/' || p.startsWith('~');
  })) return 'destructive';
  if (commands.some((c) => /^(mkfs|dd)\b/.test(c.program))) return 'destructive';

  // ── deploy_infra ──
  if (hasDeployCommand(commands)) return 'deploy_infra';

  // ── vcs_own ──
  if (commands.some((c) => c.program === 'git')) {
    // `git remote add/set-url` counts as external (Design §8.2).
    const remoteCmd = commands.find((c) => c.program === 'git' && c.argv[0] === 'remote');
    if (remoteCmd && GIT_REMOTE_MUTATING.has(remoteCmd.argv[1] ?? '')) return 'external_effect';
    const sub = commands.find((c) => c.program === 'git')?.argv[0] ?? '';
    if (GIT_OWN_SUBCOMMANDS.has(sub) || sub === '') return 'vcs_own';
    return 'vcs_own';
  }

  // ── external_effect ──
  if (hasPublishCommand(commands)) return 'external_effect';
  if (hasMailCommand(commands)) return 'external_effect';
  if (tool === 'link_send' || tool === 'link-list' || tool === 'link_list') return 'external_effect';
  if (isMcpTool(tool) && mcpMutating(tool)) return 'external_effect';
  if (isNetwork) {
    if (isHttpWrite(commands, hosts)) return 'external_effect';
    // Read-only HTTP: class read (Design §3.2), hosts still recorded.
  }

  // ── local_write ──
  if (isWrite || WRITE_TOOLS.has(tool.toLowerCase())) return 'local_write';
  if (isDelete || DELETE_TOOLS.has(tool.toLowerCase())) return 'local_write';

  // ── local_exec ──
  if (commands.length > 0) return 'local_exec';

  // ── read (default) ──
  void rawInput;
  return READ_TOOLS.has(tool.toLowerCase()) ? 'read' : 'read';
}
