/** Git, called in a way that nothing inside a workspace can influence. */

import { execFile } from 'node:child_process';

/**
 * Overrides for settings that make git run other programs. A worker may have
 * written to a workspace; its files must not decide what the supervisor executes.
 */
const HARDENED = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'commit.gpgSign=false',
  '-c', 'gc.auto=0',
];

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Alran Ultra',
  GIT_AUTHOR_EMAIL: 'ultra@alran.invalid',
  GIT_COMMITTER_NAME: 'Alran Ultra',
  GIT_COMMITTER_EMAIL: 'ultra@alran.invalid',
};

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class Git {
  constructor(
    readonly cwd: string,
    private readonly env: Readonly<Record<string, string>> = {},
  ) {}

  /** Runs git and returns whatever happened. */
  try(args: readonly string[]): Promise<GitResult> {
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    );
    return new Promise((resolve) => {
      execFile(
        'git',
        [...HARDENED, ...args],
        {
          cwd: this.cwd,
          env: { ...inherited, ...IDENTITY, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...this.env },
          maxBuffer: 256 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 128) : 0;
          resolve({ code, stdout, stderr: stderr || (error && code === 128 ? error.message : '') });
        },
      );
    });
  }

  /** Runs git and returns its output without the final newline. Throws on failure. */
  async run(args: readonly string[]): Promise<string> {
    const { code, stdout, stderr } = await this.try(args);
    if (code !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${(stderr || stdout).trim()}`);
    return stdout.replace(/\n$/u, '');
  }

  /** The commit a ref points to, or `undefined`. */
  async resolve(ref: string): Promise<string | undefined> {
    const { code, stdout } = await this.try(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return code === 0 ? stdout.trim() : undefined;
  }

  /** Paths that differ between two trees; a rename shows up as both paths. */
  async changedFiles(from: string, to: string): Promise<readonly string[]> {
    const out = await this.run(['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to]);
    return out.split('\0').filter((file) => file.length > 0);
  }
}
