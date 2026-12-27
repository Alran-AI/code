/** Telling processes apart and ending them. */
import { processAlive, processIdentity } from '@alran/ultra/node';

import type { ProcessRef } from './types.js';

export const self = (): ProcessRef => ({ pid: process.pid, identity: processIdentity(process.pid) });

export const refTo = (pid: number): ProcessRef => ({ pid, identity: processIdentity(pid) });

/** Whether this very process still runs, not a later one with its number. */
export const alive = (ref: ProcessRef): boolean => processAlive(ref.pid) && processIdentity(ref.pid) === ref.identity;

/** Signals the process group a detached child leads. */
export function signalGroup(ref: ProcessRef, signal: NodeJS.Signals): void {
  if (!alive(ref)) return;
  try {
    process.kill(-ref.pid, signal);
  } catch {
    try {
      process.kill(ref.pid, signal);
    } catch {
      // Gone already.
    }
  }
}
