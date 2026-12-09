import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Bare-`~` expansion for filesystem-path CLI values.
 *
 * Only a bare `~` expands: `~` alone, `~/rest`, and `~\rest` become paths
 * under the home directory. `~user/rest` (another user's home) is returned
 * unchanged, as is any value that merely contains `~` later on (for example
 * `a/~/b`). This matches the shell behaviour users expect when a flag value
 * is written with `=` — a form no shell expands, e.g. `--settings=~/s.json`.
 */
export function expandTildePath(value: string, homeDir: string = homedir()): string {
  if (typeof value !== 'string' || !homeDir) return value;
  if (value === '~') return homeDir;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homeDir, value.slice(2));
  }
  return value;
}

/**
 * Removes one pair of surrounding single or double quotes when the whole
 * value is wrapped in matching quotes, preserving any inner spaces. This
 * covers quoted/dragged paths that reach the parser with the quotes intact.
 */
export function stripMatchingQuotes(value: string): string {
  if (typeof value !== 'string' || value.length < 2) return value;
  const first = value[0];
  if ((first === "'" || first === '"') && value[value.length - 1] === first) {
    return value.slice(1, -1);
  }
  return value;
}

/** Expands a single path flag value (the part after `--flag` or `--flag=`). */
export function expandTildeOptionValue(
  value: string,
  homeDir: string = homedir(),
): string {
  return expandTildePath(stripMatchingQuotes(value), homeDir);
}

/**
 * Expands the value part of a raw `--flag=value` argument, preserving the
 * `--flag=` prefix and all trailing content exactly. Arguments without `=`
 * and non-path values are the caller's responsibility to select: this helper
 * expands whatever value it is handed, so call it only for path flags.
 */
export function expandTildeFlagValue(
  raw: string,
  homeDir: string = homedir(),
): string {
  if (typeof raw !== 'string') return raw;
  const separator = raw.indexOf('=');
  if (separator === -1) return expandTildeOptionValue(raw, homeDir);
  return `${raw.slice(0, separator + 1)}${expandTildeOptionValue(raw.slice(separator + 1), homeDir)}`;
}

/**
 * Commander `argParser` factory for a repeatable path flag: collects each
 * (expanded) value onto the previous array, matching the existing
 * `collectOptionValue` pattern used for `--file`.
 */
export function collectTildePathOptionValue(
  value: string,
  previous: string[],
  homeDir: string = homedir(),
): string[] {
  return [...previous, expandTildeOptionValue(value, homeDir)];
}
