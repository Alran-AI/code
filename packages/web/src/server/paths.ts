/**
 * Folders people work in can sit on a network mount that answers in seconds, or
 * not at all. One synchronous call there stops the whole server, so everything
 * that touches such a folder is asynchronous and gives up after a while, and
 * nothing scans them on a timer.
 */
import { readFileSync } from 'node:fs';

import { HttpError } from './http.js';

const NETWORK = /^(?:fuse(?!ctl)(?:\..+)?|nfs\d?|cifs|smb3?|smbfs|afs|9p|ceph|glusterfs)$/u;
const MOUNTS_FRESH_MS = 30_000;

let mounts: { at: number; points: string[] } | undefined;

/** Mount points served over a network, read from the kernel's table: it never blocks. */
export function networkMounts(table?: string): string[] {
  if (table === undefined && mounts && Date.now() - mounts.at < MOUNTS_FRESH_MS) return mounts.points;
  let text = table;
  if (text === undefined) {
    try {
      text = readFileSync('/proc/mounts', 'utf8');
    } catch {
      text = '';
    }
  }
  const points = text
    .split('\n')
    .map((line) => line.split(' '))
    .filter((fields) => NETWORK.test(fields[2] ?? ''))
    // Spaces in a mount point are written as \040.
    .map((fields) => fields[1]!.replaceAll(/\\([0-7]{3})/gu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8))));
  if (table === undefined) mounts = { at: Date.now(), points };
  return points;
}

export function onNetwork(file: string, points: readonly string[] = networkMounts()): boolean {
  return points.some((point) => file === point || file.startsWith(point.endsWith('/') ? point : `${point}/`));
}

/** The answer of a filesystem call, or an error that says the folder is not answering. */
export function within<T>(work: Promise<T>, ms = 5_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new HttpError(504, 'That folder is not answering. Try again in a moment.')), ms);
    timer.unref();
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
