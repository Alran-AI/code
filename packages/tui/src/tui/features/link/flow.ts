/**
 * The `/link` TUI command: peer list, send, held-message review, name and
 * inbound-policy overrides, and the redacted local log.
 *
 * Everything reaches the process-wide Link host; this flow only formats
 * output. The host itself is created by the launcher once the runtime is up.
 */

import type { HeldMessage, LinkLogRecord } from '@alran/link';

import { getTuiLinkHost } from '../../../runtime/link-host-registry.js';
import type { TuiLinkHost } from '../../../runtime/link-host.js';

export interface TuiLinkFlowOptions {
  readonly append: (content: string, kind?: 'final-summary' | 'warning' | 'error') => void;
}

function preview(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

function heldLine(held: HeldMessage, index: number): string {
  return `  ${index + 1}. [${held.id}] from ${held.fromName}: ${preview(held.text)}`;
}

export class TuiLinkFlow {
  constructor(private readonly opts: TuiLinkFlowOptions) {}

  async handle(args: string): Promise<void> {
    const host = getTuiLinkHost();
    if (!host || !host.enabled) {
      this.opts.append(
        'Link is not active in this session. It is enabled by default; check `link.enabled` in config.yaml or ALRAN_LINK_OFF.',
        'warning',
      );
      return;
    }
    const parts = args.trim().split(/\s+/).filter((p) => p.length > 0);
    const cmd = parts[0]?.toLocaleLowerCase();
    const append = (text: string, kind?: 'final-summary' | 'warning' | 'error') =>
      this.opts.append(text, kind);

    try {
      if (!cmd || cmd === 'list') {
        this.showStatus(host);
        return;
      }
      switch (cmd) {
        case 'send':
          await this.send(host, parts.slice(1));
          return;
        case 'held':
          this.showHeld(host);
          return;
        case 'approve':
        case 'deny': {
          const id = parts[1];
          if (!id) {
            append('Usage: /link approve <id>   (or /link deny <id>)', 'warning');
            return;
          }
          const ok = host.decideHeld(id, cmd === 'approve');
          append(ok
            ? cmd === 'approve'
              ? `Approved held message ${id}; it was delivered.`
              : `Denied held message ${id}.`
            : `No held message with id ${id} (it may have expired or already been decided).`,
            ok ? undefined : 'warning',
          );
          return;
        }
        case 'name': {
          const name = parts.slice(1).join(' ').trim();
          if (name === '') {
            append('Usage: /link name <new-name>   (or /link name to clear the override)', 'warning');
            return;
          }
          host.rename(name);
          append(`Link name is now: ${name}. Other sessions will see you as ${name}.`);
          return;
        }
        case 'inbound': {
          const policy = parts[1]?.toLocaleLowerCase();
          if (policy !== 'accept' && policy !== 'hold' && policy !== 'refuse' && policy !== 'auto') {
            append(
              `Current inbound policy: ${host.inboundPolicy ?? 'auto (decided per sender)'}.\n` +
                'Usage: /link inbound <accept|hold|refuse|auto>',
              'warning',
            );
            return;
          }
          host.setInboundOverride(policy === 'auto' ? null : policy);
          append(
            policy === 'auto'
              ? 'Inbound policy: auto (decide by the accept/hold table per sender).'
              : `Inbound policy: ${policy}.`,
          );
          return;
        }
        case 'log': {
          this.showLog(host);
          return;
        }
        default:
          this.showHelp();
      }
    } catch (error) {
      append(`link failed: ${String(error)}`, 'error');
    }
  }

  private showStatus(host: TuiLinkHost): void {
    const append = (text: string) => this.opts.append(text);
    const self = host.sessionId;
    const peers = host.listPeers();
    const held = host.listHeld();
    // Self name is the entry's display name; listPeers only shows peers.
    const entry = host.registry.readEntry(self ?? '');
    append(`Link is on. You are: ${entry?.displayName ?? '(unlinked)'}.`);
    append(peers);
    append(`Inbound policy: ${host.inboundPolicy ?? 'auto (decided per sender)'}.`);
    if (held.length > 0) {
      append(`Held for your approval (${held.length}):`);
      for (const [i, h] of held.entries()) append(heldLine(h, i));
      append('Approve with /link approve <id> or deny with /link deny <id>.');
    }
  }

  private async send(host: TuiLinkHost, rawArgs: string[]): Promise<void> {
    const append = (text: string, kind?: 'final-summary' | 'warning' | 'error') =>
      this.opts.append(text, kind);
    let rest = rawArgs;
    if (rest.length < 2) {
      append('Usage: /link send <session> <text…> [--notify-idle]', 'warning');
      return;
    }
    let notifyIdle = false;
    const last = rest[rest.length - 1];
    if (last === '--notify-idle') {
      notifyIdle = true;
      rest = rest.slice(0, -1);
      if (rest.length < 2) {
        append('Usage: /link send <session> <text…> [--notify-idle]', 'warning');
        return;
      }
    }
    const target = rest[0];
    const text = rest.slice(1).join(' ');
    const result = await host.send(target, text, notifyIdle);
    const suffix = result.reason ? ` (${result.reason})` : '';
    append(
      result.outcome === 'delivered'
        ? `Message delivered to ${target}.`
        : `Message ${result.outcome} to ${target}${suffix}.`,
      result.outcome === 'delivered' ? undefined : 'warning',
    );
  }

  private showHeld(host: TuiLinkHost): void {
    const held = host.listHeld();
    if (held.length === 0) {
      this.opts.append('No held messages.');
      return;
    }
    this.opts.append(`Held for your approval (${held.length}):`);
    for (const [i, h] of held.entries()) {
      this.opts.append(heldLine(h, i));
    }
    this.opts.append('Approve with /link approve <id> or deny with /link deny <id>. Held messages expire after 5 minutes.');
  }

  private showLog(host: TuiLinkHost): void {
    const rows = host.tailLog(15);
    if (rows.length === 0) {
      this.opts.append('No Link messages logged yet.');
      return;
    }
    this.opts.append('Last Link log entries (newest first, redacted):');
    for (const row of rows) this.formatLog(row);
  }

  private formatLog(row: LinkLogRecord): void {
    const when = new Date(row.ts).toLocaleTimeString();
    const textPart = row.text ? ` — ${preview(row.text, 80)}` : '';
    this.opts.append(`  ${when} ${row.outcome}: ${row.fromName} → ${row.toName}${textPart}`);
  }

  private showHelp(): void {
    this.opts.append(
      [
        'Link — message other Alran sessions on this machine:',
        '  /link                      — who is around + your name + held messages',
        '  /link send <session> <text> — send a short plain-text message',
        '                                   (--notify-idle: one notice when it next goes idle)',
        '  /link held                 — list held messages',
        '  /link approve <id>         — approve a held message (delivers it)',
        '  /link deny <id>            — deny a held message',
        '  /link name <name>          — set your Link name',
        '  /link inbound <accept|hold|refuse|auto> — set your inbound policy',
        '  /link log                  — last 15 redacted log entries',
      ].join('\n'),
    );
  }
}
