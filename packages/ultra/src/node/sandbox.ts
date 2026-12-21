/**
 * A box for agents and checks.
 *
 * Inside, the machine is read-only, the home directory is empty, there is no
 * network, and no way to reach services of the user through their sockets. Only
 * the workspace can be written. What is not needed is not there: that is easier
 * to get right than a list of everything that must not be read.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export type Isolation = 'bwrap' | 'none';

export interface Box {
  /** Working directory. */
  readonly cwd: string;
  readonly home: string;
  /** Search path of the session; its directories below the home stay readable. */
  readonly path: string;
  readonly writable: readonly string[];
  readonly readable?: readonly string[];
  /** Directories that look empty inside. */
  readonly hidden?: readonly string[];
  /** Files that look empty. */
  readonly masked?: readonly string[];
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

/** The command line that runs `argv` in the box. */
export function boxed(argv: readonly string[], box: Box, kind: Isolation = isolation()): readonly string[] {
  if (kind === 'none') return argv;
  const within = (dir: string): boolean => dir === box.home || dir.startsWith(`${box.home}/`);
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
    // Sockets of services live here, and a socket ignores that its file system is read-only.
    ...['/tmp', '/var/tmp', '/run', box.home, ...(box.hidden ?? [])].flatMap(hide),
    ...mount('--ro-bind', [...tools, ...(box.readable ?? [])]),
    ...mount('--bind', box.writable),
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
