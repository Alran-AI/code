/**
 * The `alran send` and `alran link log` CLI commands.
 *
 * `alran send` is a first-class (but never-a-user) sender: it registers a
 * transient `cli` registry entry, authenticates to the target session's
 * socket, and reports the honest outcome. It never counts as user input or
 * consent on the receiving side.
 */

import { Command } from 'commander';

import {
  LinkLogger,
  LinkRegistry,
  createCliSenderEntry,
  sendToSession,
} from '@alran/link';

import { prepareTuiDataDir } from '../runtime/data-dir.js';

function linkRoot(dataDir: string): string {
  return `${dataDir.replace(/\/+$/, '')}/v2/link`;
}

function printSendResult(result: { outcome: string; reason?: string }): void {
  const suffix = result.reason ? ` (${result.reason})` : '';
  const text =
    result.outcome === 'delivered'
      ? 'delivered'
      : `${result.outcome}${suffix}`;
  const line = `Message ${text}.`;
  if (result.outcome === 'delivered') {
    process.stdout.write(`${line}\n`);
  } else {
    process.stderr.write(`${line}\n`);
  }
}

export interface RegisterLinkCommandsOptions {
  readonly withLane?: <T extends object>(request: T) => T & { lane?: string };
}

export function registerLinkCommands(program: Command, _options: RegisterLinkCommandsOptions = {}): void {
  program
    .command('send <session> <text...>')
    .description('Send a short plain-text Link message to another Alran session on this machine')
    .option('--name <name>', 'display name for this sender (defaults to send-<pid>)')
    .option(
      '--notify-idle',
      'if the target is busy, get exactly one notice when it next goes idle or exits (expires after 12 h)',
    )
    .action(
      async (session: string, textParts: string[], cmdOpts: { name?: string; notifyIdle?: boolean }) => {
      const text = textParts.join(' ');
      try {
        const dataDir = await prepareTuiDataDir();
        const registry = new LinkRegistry(linkRoot(dataDir));
        const sender = createCliSenderEntry({
          registry,
          name: cmdOpts.name,
          cwd: process.cwd(),
        });
        registry.writeEntry(sender);
        const result = await sendToSession({
          registry,
          targetQuery: session,
          sender,
          text,
          ...(cmdOpts.notifyIdle ? { notifyWhenIdle: true } : {}),
        });
        printSendResult(result);
        // Best-effort cleanup of the transient entry.
        try {
          registry.removeEntry(sender.sessionId);
        } catch {
          // leave it; it is pruned as stale once this process exits
        }
        process.exitCode = result.outcome === 'delivered' ? 0 : 1;
      } catch (error) {
        process.stderr.write(`send failed: ${String(error)}\n`);
        process.exitCode = 1;
      }
      },
    );

  const link = program.command('link').description('Inspect Link (inter-session messaging)');
  link
    .command('log')
    .description('Show the last redacted Link message-log entries (newest first)')
    .option('--limit <n>', 'number of entries to show', '20')
    .option('--json', 'emit one JSON object per line')
    .action(async (cmdOpts: { limit: string; json?: boolean }) => {
      try {
        const limit = Math.max(1, Math.min(500, Number.parseInt(cmdOpts.limit, 10) || 20));
        const dataDir = await prepareTuiDataDir();
        const logger = new LinkLogger(`${linkRoot(dataDir)}/messages.jsonl`);
        const rows = logger.tail(limit);
        if (cmdOpts.json) {
          for (const row of rows) process.stdout.write(`${JSON.stringify(row)}\n`);
          return;
        }
        if (rows.length === 0) {
          process.stdout.write('No Link messages logged yet.\n');
          return;
        }
        for (const row of rows) {
          const when = new Date(row.ts).toLocaleString();
          const text = row.text ? ` — ${row.text}` : '';
          process.stdout.write(`${when}  ${row.outcome}: ${row.fromName} → ${row.toName}${text}\n`);
        }
      } catch (error) {
        process.stderr.write(`link log failed: ${String(error)}\n`);
        process.exitCode = 1;
      }
    });
}
