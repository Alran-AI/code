import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findLatestV2LayoutMigrationManifestPath } from '../../src/persistence/migration/v2-migration.js';

const PREFIX = 'current-local-runtime-';

/** Reference implementation: the original full scan, kept independent of the source. */
function collectAllManifestPaths(directory: string, depth = 0): string[] {
  if (depth > 3 || !fs.existsSync(directory)) return [];
  try {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      if (entry.isSymbolicLink()) return [];
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return collectAllManifestPaths(entryPath, depth + 1);
      return entry.isFile() && entry.name.startsWith(PREFIX) && entry.name.endsWith('.json')
        ? [entryPath]
        : [];
    });
  } catch {
    return [];
  }
}

function manifestName(compact: string): string {
  return `${PREFIX}${compact}.json`;
}

describe('findLatestV2LayoutMigrationManifestPath', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'alran-manifest-lookup-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const writeManifest = (relativePath: string): string => {
    const fullPath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, '{}\n', 'utf-8');
    return fullPath;
  };

  it('returns undefined for a missing or empty root', () => {
    expect(findLatestV2LayoutMigrationManifestPath(path.join(root, 'nope'))).toBeUndefined();
    expect(findLatestV2LayoutMigrationManifestPath(root)).toBeUndefined();
  });

  it('descends the date tree to the largest day directory', () => {
    const oldest = writeManifest('2025/12/31/current-local-runtime-20251231-235959-000.json');
    const middle = writeManifest('2026/01/15/current-local-runtime-20260115-101010-100.json');
    const newest = writeManifest('2026/02/03/current-local-runtime-20260203-080000-250.json');

    expect(findLatestV2LayoutMigrationManifestPath(root)).toBe(newest);
    expect(collectAllManifestPaths(root).sort().at(-1)).toBe(newest);
    expect(oldest).toBeTruthy();
    expect(middle).toBeTruthy();
  });

  it('prefers a root-level manifest over the date tree, like the path sort does', () => {
    const dated = writeManifest('2026/12/22/current-local-runtime-20261222-101010-100.json');
    const rootLevel = writeManifest(manifestName('20200101-000000-000'));

    // Lexicographic path order: 'c' (0x63) sorts above '2' (0x32), so the
    // root-level file wins even though its timestamp is older. The shortcut
    // must reproduce the full scan, not "the newest timestamp".
    expect(findLatestV2LayoutMigrationManifestPath(root)).toBe(rootLevel);
    expect(collectAllManifestPaths(root).sort().at(-1)).toBe(rootLevel);
    expect(dated).toBeTruthy();
  });

  it('collects stray manifests at visited levels', () => {
    const yearStray = writeManifest(`2026/${manifestName('20260601-000000-000')}`);
    const monthStray = writeManifest(`2026/07/${manifestName('20260701-000000-000')}`);
    const dayFile = writeManifest(`2026/07/02/${manifestName('20260702-000000-000')}`);

    // Every visited level contributes a stray. The year stray wins the path
    // sort because 'current-...' (0x63) sorts above the month dir '07' (0x30).
    expect(collectAllManifestPaths(root)).toHaveLength(3);
    const expected = collectAllManifestPaths(root).sort().at(-1);
    expect(expected).toBe(yearStray);
    expect(findLatestV2LayoutMigrationManifestPath(root)).toBe(expected);
    expect(monthStray).toBeTruthy();
    expect(dayFile).toBeTruthy();
  });

  it('returns undefined when a date level holds a non-conforming directory', () => {
    writeManifest('2026/12/22/current-local-runtime-20261222-101010-100.json');
    fs.mkdirSync(path.join(root, 'backups'), { recursive: true });

    expect(findLatestV2LayoutMigrationManifestPath(root)).toBeUndefined();
    // The full scan still finds the manifest; only the shortcut gives up.
    expect(collectAllManifestPaths(root)).toHaveLength(1);
  });

  it('matches the full scan on randomized conforming trees', () => {
    let seed = 0x5eed;
    const random = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };

    for (let iteration = 0; iteration < 60; iteration++) {
      fs.rmSync(root, { recursive: true, force: true });
      fs.mkdirSync(root, { recursive: true });

      const years = ['2024', '2025', '2026'].filter(() => random() < 0.8);
      if (years.length === 0) years.push('2026');
      for (const year of years) {
        const months = ['01', '06', '12'].filter(() => random() < 0.7);
        if (random() < 0.3) fs.mkdirSync(path.join(root, year), { recursive: true });
        for (const month of months) {
          const days = ['02', '15', '28'].filter(() => random() < 0.7);
          if (random() < 0.2) fs.mkdirSync(path.join(root, year, month), { recursive: true });
          for (const day of days) {
            const files = Array.from({ length: Math.floor(random() * 3) }, () =>
              manifestName(`${year}${month}${day}-120000-000`),
            );
            for (const file of files) {
              fs.mkdirSync(path.join(root, year, month, day), { recursive: true });
              fs.writeFileSync(path.join(root, year, month, day, file), '{}\n', 'utf-8');
            }
          }
          if (random() < 0.2) {
            fs.mkdirSync(path.join(root, year, month), { recursive: true });
            fs.writeFileSync(
              path.join(root, year, month, manifestName('20260101-000000-000')),
              '{}\n',
              'utf-8',
            );
          }
        }
        if (random() < 0.15) {
          fs.mkdirSync(path.join(root, year), { recursive: true });
          fs.writeFileSync(
            path.join(root, year, manifestName('20260101-000000-000')),
            '{}\n',
            'utf-8',
          );
        }
      }
      if (random() < 0.15) {
        fs.writeFileSync(
          path.join(root, manifestName('20260101-000000-000')),
          '{}\n',
          'utf-8',
        );
      }
      if (random() < 0.2) {
        fs.writeFileSync(path.join(root, 'legacy-note.txt'), 'ignored\n', 'utf-8');
      }
      // A subdirectory below a day level is ignored by both implementations.
      if (random() < 0.2) {
        const nested = path.join(root, '2026', '12', '28', 'nested');
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(path.join(nested, manifestName('20991231-000000-000')), '{}\n', 'utf-8');
      }

      const expected = collectAllManifestPaths(root).sort().at(-1);
      expect(findLatestV2LayoutMigrationManifestPath(root)).toBe(expected);
    }
  });
});