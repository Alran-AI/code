/**
 * Every Alran process of this user, read from /proc. Link tells what the ones
 * with a terminal are doing, and takes messages for them.
 */
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';

import { createCliSenderEntry, LinkRegistry, sendToSession } from '@alran/link';

import type { AlranProcess } from '../shared/protocol.js';

/** Clock ticks per second in /proc; 100 on every Linux this runs on. */
const TICKS = 100;

interface Sample {
  ticks: number;
  at: number;
}

export interface ProcessContext {
  readonly selfPid: number;
  readonly acpPid: number | undefined;
  /** What the web's own agent process is working on. */
  readonly acpAction: string;
  /** Ultra supervisors and workers by process id. */
  readonly runs: ReadonlyMap<number, { title: string; project: string }>;
}

export interface ProcessOptions {
  readonly dataDir: string;
  /** Only processes that use this data directory; for tests and shared machines. */
  readonly onlyOwnData?: boolean;
  readonly proc?: string;
}

export function looksLikeAlran(argv: readonly string[]): boolean {
  const [program = '', ...rest] = argv;
  // A running Alran renames itself; then this is its whole command line.
  if (/(^|\/)alran(-code)?( (acp|exec|ultra|web|schedule))?$/u.test(program)) return true;
  if (!/(^|\/)node[0-9]*$/u.test(program)) return false;
  return rest.some(
    (arg) =>
      /(^|\/)bin\/alran$/u.test(arg) ||
      /(^|\/)node_modules\/alran\/cli\.js$/u.test(arg) ||
      /alran[^/]*\/(dist\/)?cli\.js$/iu.test(arg),
  );
}

export function kindOf(
  argv: readonly string[],
  hasTerminal: boolean,
): AlranProcess['kind'] {
  const [program = '', ...rest] = argv;
  const words = [...program.split(' ').slice(1), ...rest];
  const has = (word: string): boolean => words.includes(word);
  if (has('ultra')) return 'ultra';
  if (has('acp')) return 'acp';
  if (has('exec')) return 'exec';
  if (has('web')) return 'web';
  if (has('schedule')) return 'schedule';
  return hasTerminal ? 'tui' : 'other';
}

export class ProcessMonitor {
  private readonly samples = new Map<number, Sample>();
  private readonly links: LinkRegistry;
  private readonly proc: string;

  constructor(private readonly options: ProcessOptions) {
    this.links = new LinkRegistry(path.join(options.dataDir, 'v2', 'link'));
    this.proc = options.proc ?? '/proc';
  }

  private read(pid: number, file: string): string {
    return readFileSync(path.join(this.proc, String(pid), file), 'utf8');
  }

  private usesOwnData(pid: number): boolean {
    try {
      return this.read(pid, 'environ').split('\0').includes(`ALRAN_DATA_DIR=${this.options.dataDir}`);
    } catch {
      return false;
    }
  }

  list(context: ProcessContext): AlranProcess[] {
    const uid = process.getuid?.();
    const linked = new Map(
      this.safeLinks().map((entry) => [entry.pid, entry] as const),
    );
    let pids: number[];
    try {
      pids = readdirSync(this.proc).filter((name) => /^\d+$/u.test(name)).map(Number);
    } catch {
      return [];
    }
    const uptime = Number(readFileSync(path.join(this.proc, 'uptime'), 'utf8').split(' ')[0]);
    const now = Date.now();
    const found: AlranProcess[] = [];
    const seen = new Set<number>();
    for (const pid of pids) {
      try {
        if (uid !== undefined && statSync(path.join(this.proc, String(pid))).uid !== uid) continue;
        const argv = this.read(pid, 'cmdline').split('\0').filter(Boolean);
        const link = linked.get(pid);
        const run = context.runs.get(pid);
        const own = pid === context.selfPid || pid === context.acpPid;
        if (!own && !run && !link && !looksLikeAlran(argv)) continue;
        if (this.options.onlyOwnData && !own && !this.usesOwnData(pid)) continue;
        // Fields after the name, which may itself contain spaces: state is field 3.
        const stat = this.read(pid, 'stat');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const ticks = Number(fields[11]) + Number(fields[12]);
        const uptimeSeconds = Math.max(0, uptime - Number(fields[19]) / TICKS);
        const last = this.samples.get(pid);
        const cpu =
          last && now > last.at
            ? ((ticks - last.ticks) / TICKS / ((now - last.at) / 1000)) * 100
            : (ticks / TICKS / Math.max(1, uptimeSeconds)) * 100;
        this.samples.set(pid, { ticks, at: now });
        seen.add(pid);
        const rss = /^VmRSS:\s+(\d+) kB$/mu.exec(this.read(pid, 'status'));
        let cwd = run?.project ?? link?.cwd ?? '';
        try {
          cwd = readlinkSync(path.join(this.proc, String(pid), 'cwd'));
        } catch {
          // Gone, or not readable.
        }
        const kind =
          pid === context.selfPid
            ? 'web'
            : pid === context.acpPid
              ? 'acp'
              : run
                ? 'ultra'
                : kindOf(argv, Number(fields[4]) !== 0);
        const action =
          pid === context.selfPid
            ? 'Serving this page'
            : pid === context.acpPid
              ? context.acpAction
              : run
                ? `Ultra: ${run.title}`
                : link
                  ? link.state === 'busy'
                    ? 'Working'
                    : 'Waiting for input'
                  : 'Running';
        found.push({
          pid,
          kind,
          cwd,
          name:
            pid === context.selfPid
              ? 'alran web'
              : pid === context.acpPid
                ? 'Web agent (alran acp)'
                : (link?.displayName ?? (run ? 'Ultra run' : `alran ${kind}`)),
          ...(link?.model ? { model: link.model } : {}),
          action,
          cpuPercent: Math.round(Math.max(0, cpu) * 10) / 10,
          rssBytes: rss ? Number(rss[1]) * 1024 : 0,
          uptimeSeconds: Math.round(uptimeSeconds),
          ...(link && pid !== context.acpPid ? { linkId: link.sessionId } : {}),
          self: pid === context.selfPid,
        });
      } catch {
        // The process ended while it was read.
      }
    }
    for (const pid of this.samples.keys()) if (!seen.has(pid)) this.samples.delete(pid);
    return found.sort((a, b) => Number(b.self) - Number(a.self) || b.cpuPercent - a.cpuPercent);
  }

  private safeLinks() {
    try {
      return this.links.list();
    } catch {
      return [];
    }
  }

  /** Stops processes, but only ones that are on the list right now. */
  stop(pids: readonly number[], context: ProcessContext): number[] {
    const known = new Map(this.list(context).map((entry) => [entry.pid, entry]));
    const stopped: number[] = [];
    for (const pid of pids) {
      const entry = known.get(pid);
      if (!entry || entry.self) continue;
      try {
        process.kill(pid, 'SIGTERM');
        stopped.push(pid);
      } catch {
        // It ended already.
      }
    }
    return stopped;
  }

  async send(linkId: string, text: string): Promise<{ outcome: string; reason?: string }> {
    const sender = createCliSenderEntry({ registry: this.links, name: 'alran-web', cwd: process.cwd() });
    this.links.writeEntry(sender);
    try {
      return await sendToSession({ registry: this.links, targetQuery: linkId, sender, text });
    } finally {
      this.links.removeEntry(sender.sessionId);
    }
  }
}
