import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const ACTIVE_PROCESS_DIRECTORY = '.alran-active';
const PENDING_UPDATE_FILE = '.alran-update-pending.json';
const PENDING_UPDATE_SCHEMA_VERSION = 1;

/**
 * Registers this process as a user of its npm-prefix installation without
 * loading the update scheduler/activator implementation. The marker prevents
 * an update from swapping out package files while even lightweight CLI
 * commands such as `--help` are still importing them.
 */
export function registerAlranPrefixProcess(
  entryFile = process.argv[1],
): (() => void) | undefined {
  const prefix = resolvePrefixForProcessMarker(entryFile);
  if (!prefix) return undefined;
  const directory = path.join(prefix, ACTIVE_PROCESS_DIRECTORY);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const marker = path.join(directory, `${process.pid}.json`);
  let removed = false;
  const removeOnExit = () => rmSync(marker, { force: true });
  const remove = () => {
    if (removed) return;
    removed = true;
    process.off('exit', removeOnExit);
    rmSync(marker, { force: true });
  };
  writeFileSync(marker, `${JSON.stringify({ pid: process.pid, startedAtMs: Date.now() })}\n`, {
    mode: 0o600,
  });
  process.once('exit', removeOnExit);
  return remove;
}

/** Returns live prefix processes, removing stale PID markers as it scans. */
export function countAlranPrefixUpdateBlockers(
  activePrefix: string,
  currentPid = process.pid,
): number | undefined {
  const directory = path.join(activePrefix, ACTIVE_PROCESS_DIRECTORY);
  if (!existsSync(directory)) return 0;
  let markerNames: string[];
  try {
    markerNames = readdirSync(directory);
  } catch {
    return undefined;
  }
  let blockers = 0;
  for (const name of markerNames) {
    if (!name.endsWith('.json')) continue;
    const pid = Number(name.slice(0, -5));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === currentPid) continue;
    if (isProcessAlive(pid)) {
      blockers += 1;
      continue;
    }
    try {
      rmSync(path.join(directory, name), { force: true });
    } catch {
      // A stale marker does not block activation; the detached helper also retries cleanup.
    }
  }
  return blockers;
}

function resolvePrefixForProcessMarker(entryFile: string | undefined): string | undefined {
  if (!entryFile) return undefined;
  let resolvedEntry = entryFile;
  try {
    resolvedEntry = realpathSync(entryFile);
  } catch {
    // Legacy install receipts can still identify a prefix if the entry was removed mid-update.
  }
  let current = path.dirname(resolvedEntry);
  for (;;) {
    const receiptFile = path.join(current, 'install.json');
    if (existsSync(receiptFile)) {
      try {
        const receipt = JSON.parse(readFileSync(receiptFile, 'utf8')) as {
          updateOwner?: unknown;
          prefix?: unknown;
        };
        if (receipt.updateOwner === 'npm-prefix' && typeof receipt.prefix === 'string') {
          return receipt.prefix;
        }
      } catch {
        return undefined;
      }
    }
    const pendingFile = path.join(current, PENDING_UPDATE_FILE);
    if (existsSync(pendingFile)) {
      try {
        const pending = JSON.parse(readFileSync(pendingFile, 'utf8')) as {
          schemaVersion?: unknown;
          activePrefix?: unknown;
        };
        return pending.schemaVersion === PENDING_UPDATE_SCHEMA_VERSION &&
          typeof pending.activePrefix === 'string' &&
          path.resolve(pending.activePrefix) === path.resolve(current)
          ? pending.activePrefix
          : undefined;
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
