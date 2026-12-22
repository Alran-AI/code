/**
 * A box for agents and checks.
 *
 * Inside, the system is read-only, homes, data and other projects are not there,
 * there is no network, and no way to reach services of the user through their sockets. Only
 * the workspace can be written. What is not needed is not there: that is easier
 * to get right than a list of everything that must not be read.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Loan } from '../engine/index.js';

export type Isolation = 'bwrap' | 'none';

export interface Box {
  /** Working directory. */
  readonly cwd: string;
  readonly home: string;
  /** Search path of the session; its directories outside of the system stay readable. */
  readonly path: string;
  readonly writable: readonly string[];
  readonly readable?: readonly string[];
  /** Directories that look empty inside. */
  readonly hidden?: readonly string[];
  /** Files that look empty. */
  readonly masked?: readonly string[];
  /** Dependencies that appear in the workspace. Writing there works, and is forgotten. */
  readonly lent?: readonly Loan[];
  /** Only when the contract allows it. */
  readonly network?: boolean;
}

let detected: Isolation | undefined;

/** Whether this machine can isolate. Tried, not guessed: many systems have the tool but forbid it. */
export function isolation(): Isolation {
  detected ??=
    process.platform === 'linux' &&
    spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', '--proc', '/proc', 'true'], {
      timeout: 10_000,
    }).status === 0
      ? 'bwrap'
      : 'none';
  return detected;
}

let overlays: boolean | undefined;

/** Tools like test runners keep caches next to the dependencies. Older systems only let them read. */
function overlay(): boolean {
  overlays ??=
    spawnSync('bwrap', ['--ro-bind', '/', '/', '--overlay-src', '/usr', '--tmp-overlay', '/usr', 'true'], {
      timeout: 10_000,
    }).status === 0;
  return overlays;
}

function lend(loans: readonly Loan[]): readonly string[] {
  return loans
    .filter(({ from, to }) => existsSync(from) && existsSync(to))
    .flatMap(({ from, to }) => [
      // Also where they really are, because some tools remember absolute paths.
      '--ro-bind', from, from,
      ...(overlay() ? ['--overlay-src', from, '--tmp-overlay', to] : ['--ro-bind', from, to]),
    ]);
}

/** Where programs and their settings live. Everything else at the top of the disk belongs to somebody. */
const SYSTEM = new Set(['bin', 'boot', 'dev', 'etc', 'gnu', 'lib', 'lib32', 'lib64', 'libx32', 'nix', 'opt', 'proc', 'run', 'sbin', 'snap', 'sys', 'tmp', 'usr', 'var']);

const elsewhere = (): readonly string[] =>
  readdirSync('/', { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() && !SYSTEM.has(entry.name) ? [`/${entry.name}`] : []));

/** The command line that runs `argv` in the box. */
export function boxed(argv: readonly string[], box: Box, kind: Isolation = isolation()): readonly string[] {
  if (kind === 'none') return argv;
  // Sockets of services live in the first three, and a socket ignores that its file system is read-only.
  const empty = ['/tmp', '/var/tmp', '/run', ...elsewhere(), box.home, ...(box.hidden ?? [])];
  const within = (dir: string): boolean => [...elsewhere(), box.home].some((root) => dir.startsWith(`${root}/`));
  const tools = box.path
    .split(path.delimiter)
    .filter((dir) => within(dir) && dir !== box.home)
    // Interpreters keep their libraries next to `bin`.
    .flatMap((dir) => (path.basename(dir) === 'bin' ? [dir, path.join(path.dirname(dir), 'lib')] : [dir]));
  const hide = (dir: string): readonly string[] => (existsSync(dir) ? ['--tmpfs', dir] : []);
  const mount = (flag: string, dirs: readonly string[]): readonly string[] =>
    [...new Set(dirs)].filter((dir) => existsSync(dir)).flatMap((dir) => [flag, dir, dir]);
  return [
    'bwrap',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    ...empty.flatMap(hide),
    ...mount('--ro-bind', [...tools, ...(box.readable ?? [])]),
    ...mount('--bind', box.writable),
    ...lend(box.lent ?? []),
    ...(box.masked ?? []).filter((file) => existsSync(file)).flatMap((file) => ['--dev-bind', '/dev/null', file]),
    ...(box.network ? resolver() : ['--unshare-net']),
    '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--new-session',
    '--die-with-parent',
    '--chdir', box.cwd,
    '--',
    ...argv,
  ];
}

/** Name resolution often lives in `/run`, which is hidden. */
function resolver(): readonly string[] {
  const dir = '/run/systemd/resolve';
  return existsSync(dir) ? ['--ro-bind', dir, dir] : [];
}

/**
 * Runs inside the box: offers a unix socket as a loopback port and starts the
 * command. It is the one opening in the box, and a model is all that is behind it.
 */
const RELAY = `
const net = require('node:net');
const { spawn } = require('node:child_process');
const [socket, port, program, ...args] = process.argv.slice(1);
net.createServer((near) => {
  const far = net.connect(socket);
  near.on('error', () => far.destroy());
  far.on('error', () => near.destroy());
  near.pipe(far).pipe(near);
}).listen(Number(port), '127.0.0.1', () => {
  const child = spawn(program, args, { stdio: 'inherit' });
  child.on('error', (error) => { console.error(error.message); process.exit(127); });
  child.on('exit', (code) => process.exit(code ?? 1));
});
`;

/** Port of the relay. It exists only in the private network of one box. */
export const RELAY_PORT = 4100;

export function relayed(argv: readonly string[], socket: string): readonly string[] {
  return [process.execPath, '-e', RELAY, '--', socket, String(RELAY_PORT), ...argv];
}
