import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import module from 'node:module';
import path from 'node:path';

// Node 22.1+; the installed type definitions are older.
const nodeModule = module as unknown as {
  enableCompileCache?: (directory: string) => unknown;
};

/**
 * Lets Node keep the compiled bundle between runs; compiling it was about a
 * quarter of the time to the first screen.
 *
 * The cache lives in the data directory, not the shared temp directory, so no
 * other user can put code in it. It is skipped until that directory exists:
 * creating it here would hide a first run.
 */
export function enableTuiCompileCache(
  dataDir: string,
  version: string,
  enable: ((directory: string) => unknown) | undefined = nodeModule.enableCompileCache,
): void {
  if (!enable || !existsSync(dataDir)) return;
  const root = path.join(dataDir, 'cache', 'node-compile');
  enable(path.join(root, version));
  // Every release names its files anew, so an older version's cache is dead weight.
  void removeOtherVersions(root, version).catch(() => undefined);
}

async function removeOtherVersions(root: string, version: string): Promise<void> {
  for (const name of await readdir(root)) {
    if (name !== version) await rm(path.join(root, name), { recursive: true, force: true });
  }
}
