/** Disk, memory and load, and a warning before something is full. */
import { readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { availableParallelism, freemem, loadavg, tmpdir, totalmem } from 'node:os';

import type { Health } from '../shared/protocol.js';

const GIB = 1024 ** 3;

export function availableMemory(): number {
  try {
    const found = /^MemAvailable:\s+(\d+) kB$/mu.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (found) return Number(found[1]) * 1024;
  } catch {
    // Not Linux.
  }
  return freemem();
}

export function warningsFor(health: Omit<Health, 'warnings'>): string[] {
  const warnings: string[] = [];
  for (const disk of health.disks) {
    const used = 1 - disk.freeBytes / disk.totalBytes;
    if (used > 0.9 || disk.freeBytes < GIB) {
      warnings.push(
        `${disk.label} is ${String(Math.round(used * 100))}% full (${(disk.freeBytes / GIB).toFixed(1)} GB free).`,
      );
    }
  }
  const free = health.memory.availableBytes / health.memory.totalBytes;
  if (free < 0.1) warnings.push(`Only ${String(Math.round(free * 100))}% of the memory is available.`);
  if (health.load[0] > health.cpus * 2) {
    warnings.push(`Load ${health.load[0].toFixed(1)} on ${String(health.cpus)} processors.`);
  }
  return warnings;
}

export async function readHealth(dataDir: string): Promise<Health> {
  const places = [
    { label: 'Data directory disk', path: dataDir },
    { label: '/tmp', path: '/tmp' },
    ...(tmpdir() === '/tmp' ? [] : [{ label: 'Temporary directory', path: tmpdir() }]),
  ];
  const disks = (
    await Promise.all(
      places.map(async (place) => {
        try {
          const info = await statfs(place.path);
          return {
            ...place,
            freeBytes: info.bavail * info.bsize,
            totalBytes: info.blocks * info.bsize,
          };
        } catch {
          return undefined;
        }
      }),
    )
  ).filter((disk) => disk !== undefined);
  const [one = 0, five = 0, fifteen = 0] = loadavg();
  const health = {
    disks,
    memory: { availableBytes: availableMemory(), totalBytes: totalmem() },
    load: [one, five, fifteen] as [number, number, number],
    cpus: availableParallelism(),
  };
  return { ...health, warnings: warningsFor(health) };
}
