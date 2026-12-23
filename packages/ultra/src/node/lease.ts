/** Who drives a run. One supervisor per run, also after crashes and reboots. */

import { mkdirSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { processAlive } from './processes.js';
import { readJson, writeAtomic } from './run-dir.js';

export interface Lease {
  readonly pid: number;
  /** Tells this process from a later one that got the same pid. */
  readonly identity: string;
  readonly since: number;
}

/** Changes with every boot and every process, so a recycled pid is not mistaken. */
export function processIdentity(pid: number): string {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    // The command name may contain spaces and parentheses; fields start after it.
    const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return `${boot}:${started ?? ''}`;
  } catch {
    return '';
  }
}

export function holderOf(file: string): Lease | undefined {
  const lease = readJson(file) as Lease | undefined;
  if (!lease || typeof lease.pid !== 'number' || !processAlive(lease.pid)) return undefined;
  return processIdentity(lease.pid) === lease.identity ? lease : undefined;
}

/** Takes the lease, or returns `undefined` when another living process has it. */
export function acquireLease(file: string): (() => void) | undefined {
  const guard = `${file}.lock`;
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    mkdirSync(guard);
  } catch {
    // Held for microseconds. One that is old belongs to a process that died in here.
    let age = 0;
    try {
      age = Date.now() - statSync(guard).mtimeMs;
    } catch {
      // Released in between; the caller may simply try again.
    }
    if (age > 10_000) rmSync(guard, { recursive: true, force: true });
    return undefined;
  }
  try {
    const holder = holderOf(file);
    if (holder) return undefined;
    const mine: Lease = {
      pid: process.pid,
      identity: processIdentity(process.pid),
      since: Date.now(),
    };
    writeAtomic(file, JSON.stringify(mine));
  } finally {
    rmdirSync(guard);
  }
  return () => {
    if (holderOf(file)?.pid === process.pid) rmSync(file, { force: true });
  };
}
