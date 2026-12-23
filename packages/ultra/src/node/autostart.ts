/** Bringing runs back: after a crash, a closed terminal or a reboot. */

import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { foldAll } from '../engine/index.js';
import { readLog } from './file-log.js';
import { holderOf } from './lease.js';
import { runDir, type KnownRun } from './run-dir.js';

/** Runs that are not finished and that nobody drives. */
export function unattended(runs: readonly KnownRun[]): readonly KnownRun[] {
  return runs.filter(({ runId, project }) => {
    const paths = runDir(project, runId);
    if (holderOf(paths.lease)) return false;
    try {
      const events = readLog(paths.events);
      return events.length > 0 && !foldAll(events).finished;
    } catch {
      // A damaged log needs a person; `status` says so.
      return false;
    }
  });
}

/** Starts a supervisor that no longer depends on this process or its terminal. */
export async function launch(input: {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly log: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<number> {
  mkdirSync(path.dirname(input.log), { recursive: true });
  const log = openSync(input.log, 'a');
  try {
    const [program = '', ...args] = input.argv;
    const child = spawn(program, args, {
      cwd: input.cwd,
      env: input.env ?? process.env,
      detached: true,
      stdio: ['ignore', log, log],
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
    return child.pid!;
  } finally {
    closeSync(log);
  }
}

export interface Autostart {
  readonly file: string;
  readonly content: string;
  readonly enable: readonly string[];
  readonly disable: readonly string[];
}

const NAME = 'alran-ultra';

/**
 * What has to be installed so that `argv` runs once after every boot or login.
 * Nothing here needs root. `undefined`: not supported on this platform.
 */
export function autostart(input: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly argv: readonly string[];
  /** PATH for the supervisors; the one of a service does not find user tools. */
  readonly path: string;
}): Autostart | undefined {
  if (input.platform === 'linux') {
    const file = path.join(input.home, '.config', 'systemd', 'user', `${NAME}.service`);
    return {
      file,
      content: [
        '[Unit]',
        'Description=Continue unfinished Alran Ultra runs',
        '',
        '[Service]',
        'Type=oneshot',
        // The supervisors it starts have to survive the end of this command.
        'RemainAfterExit=yes',
        'KillMode=process',
        `Environment=${systemdQuote(`PATH=${input.path}`, false)}`,
        `ExecStart=${input.argv.map((argument) => systemdQuote(argument, true)).join(' ')}`,
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
      enable: ['systemctl', '--user', 'enable', file],
      disable: ['systemctl', '--user', 'disable', `${NAME}.service`],
    };
  }
  if (input.platform === 'darwin') {
    const label = `dev.${NAME}`;
    const file = path.join(input.home, 'Library', 'LaunchAgents', `${label}.plist`);
    return {
      file,
      content: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        `<key>Label</key><string>${label}</string>`,
        '<key>ProgramArguments</key><array>',
        ...input.argv.map((argument) => `<string>${xml(argument)}</string>`),
        '</array>',
        `<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(input.path)}</string></dict>`,
        '<key>RunAtLoad</key><true/>',
        '<key>AbandonProcessGroup</key><true/>',
        '</dict></plist>',
        '',
      ].join('\n'),
      enable: ['launchctl', 'load', '-w', file],
      disable: ['launchctl', 'unload', '-w', file],
    };
  }
  return undefined;
}

function systemdQuote(value: string, command: boolean): string {
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%');
  return `"${command ? escaped.replaceAll('$', '$$$$') : escaped}"`;
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
