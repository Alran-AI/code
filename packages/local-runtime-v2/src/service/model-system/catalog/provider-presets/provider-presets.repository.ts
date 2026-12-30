import { chmodSync, renameSync } from 'node:fs';
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { retryWindowsFileSystemOperation } from '@alran/shared';

const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));

export interface ProviderPresetRepositoryOptions {
  readonly dataDir?: string;
  readonly bundledCatalogPath?: string;
  readonly localCatalogPath?: string;
}

function resolveProviderPresetBundledCatalogPaths(
  options: ProviderPresetRepositoryOptions,
): string[] {
  if (options.bundledCatalogPath) return [options.bundledCatalogPath];
  return [
    join(MODULE_DIRECTORY, 'assets', 'models-dev-catalog.json.gz'),
    join(MODULE_DIRECTORY, '..', '..', '..', '..', '..', 'assets', 'models-dev-catalog.json.gz'),
  ];
}

export function resolveProviderPresetLocalCatalogPath(
  options: ProviderPresetRepositoryOptions,
): string | undefined {
  return (
    options.localCatalogPath ??
    (options.dataDir ? join(options.dataDir, 'cache', 'models-dev-catalog.json') : undefined)
  );
}

export async function readProviderPresetSnapshotCandidates(
  options: ProviderPresetRepositoryOptions,
): Promise<unknown[]> {
  const candidates = await Promise.all([
    ...resolveProviderPresetBundledCatalogPaths(options).map((filePath) =>
      readCatalogSnapshot(filePath),
    ),
    readCatalogSnapshot(resolveProviderPresetLocalCatalogPath(options)),
  ]);
  return candidates.filter((candidate) => candidate !== undefined);
}

export async function writeProviderPresetSnapshot(
  filePath: string,
  snapshot: unknown,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(snapshot), { mode: 0o600 });
  try {
    retryWindowsFileSystemOperation(() => renameSync(temporaryPath, filePath));
    retryWindowsFileSystemOperation(() => chmodSync(filePath, 0o600));
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

/** Time since the snapshot was last known to be up to date; Infinity when there is none. */
export async function providerPresetSnapshotAge(filePath: string, now: number): Promise<number> {
  try {
    const age = now - (await stat(filePath)).mtimeMs;
    // A clock that was set back must not keep an old snapshot for good.
    return age < 0 ? Number.POSITIVE_INFINITY : age;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** The source had nothing newer. A failure only means that the next start asks again. */
export async function markProviderPresetSnapshotFresh(filePath: string): Promise<void> {
  const now = new Date();
  await utimes(filePath, now, now).catch(() => undefined);
}

async function readCatalogSnapshot(filePath: string | undefined): Promise<unknown> {
  if (!filePath) return undefined;
  try {
    const contents = filePath.endsWith('.gz')
      ? gunzipSync(await readFile(filePath)).toString('utf8')
      : await readFile(filePath, 'utf8');
    return JSON.parse(contents);
  } catch {
    return undefined;
  }
}
