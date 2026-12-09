import type { ToolResult } from '@alran/agent-core/tools';

export const DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS = 120;
export const MAX_FOREGROUND_BASH_TIMEOUT_SECONDS = 300;
export const MAX_MANAGED_BASH_TIMEOUT_SECONDS = 3_600;
export const MAX_BASH_TIMEOUT_SECONDS = 2_147_483;
export const DEFAULT_FOREGROUND_BASH_SOFT_YIELD_MS = 60_000;
export const BASH_DEFAULT_BACKGROUND_TIMEOUT_MS_ENV = 'BASH_DEFAULT_BACKGROUND_TIMEOUT_MS';
export const MAX_BASH_TIMEOUT_MS = MAX_BASH_TIMEOUT_SECONDS * 1000;

/**
 * Parse `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` (milliseconds only — plain
 * seconds are not reinterpreted) into a clamped millisecond default.
 * Returns `undefined` for unset, blank, non-numeric, zero, negative, or
 * non-finite values so callers fall back to the existing no-timeout
 * (runtime-limit) behavior. Never throws. Values above
 * {@link MAX_BASH_TIMEOUT_SECONDS} are clamped to that bound.
 */
export function parseBashDefaultBackgroundTimeoutMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | undefined {
  const raw = env?.[BASH_DEFAULT_BACKGROUND_TIMEOUT_MS_ENV];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  // Strict integer-ms form only: rejects '60s', 'Infinity', 'NaN', '0.5', hex, etc.
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const ms = Number(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(ms, MAX_BASH_TIMEOUT_MS);
}

export interface LocalBashTiming {
  commandTimeoutSeconds?: number;
  requestedTimeoutSeconds?: number;
  commandTimerStartedAt?: number;
  commandDeadlineAt?: number;
}

export function resolveLocalBashTiming(
  timeout: number | undefined,
  mode: 'direct_foreground' | 'managed_foreground' | 'explicit_background',
  env: Readonly<Record<string, string | undefined>> = process.env,
): LocalBashTiming {
  const normalizedTimeout =
    mode === 'managed_foreground' &&
    timeout !== undefined &&
    (!Number.isFinite(timeout) || timeout <= 0)
      ? undefined
      : timeout;
  if (
    normalizedTimeout !== undefined &&
    (!Number.isFinite(normalizedTimeout) ||
      normalizedTimeout <= 0 ||
      (mode !== 'managed_foreground' && normalizedTimeout > MAX_BASH_TIMEOUT_SECONDS))
  ) {
    throw new Error(
      `timeout must be a finite positive number of seconds, at most ${MAX_BASH_TIMEOUT_SECONDS}.`,
    );
  }
  // Explicit background with no caller timeout: honor the env default
  // (BASH_DEFAULT_BACKGROUND_TIMEOUT_MS, ms) when valid. It is a default,
  // not a user-requested timeout, so requestedTimeoutSeconds stays unset.
  const envBackgroundTimeoutSeconds =
    mode === 'explicit_background' && normalizedTimeout === undefined
      ? (() => {
          const ms = parseBashDefaultBackgroundTimeoutMs(env);
          return ms === undefined ? undefined : ms / 1000;
        })()
      : undefined;
  const commandTimeoutSeconds =
    mode === 'explicit_background'
      ? (normalizedTimeout ?? envBackgroundTimeoutSeconds)
      : mode === 'managed_foreground'
        ? Math.min(
            normalizedTimeout ?? MAX_MANAGED_BASH_TIMEOUT_SECONDS,
            MAX_MANAGED_BASH_TIMEOUT_SECONDS,
          )
        : Math.min(
            normalizedTimeout ?? DEFAULT_FOREGROUND_BASH_TIMEOUT_SECONDS,
            MAX_FOREGROUND_BASH_TIMEOUT_SECONDS,
          );
  return {
    commandTimeoutSeconds,
    ...(normalizedTimeout !== undefined && normalizedTimeout !== commandTimeoutSeconds
      ? { requestedTimeoutSeconds: normalizedTimeout }
      : {}),
  };
}

export function validateBashCommand(command: string): void {
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error('command must be a non-empty shell command.');
  }
}

export function withLocalBashTiming(result: ToolResult, timing: LocalBashTiming): ToolResult {
  const text =
    timing.requestedTimeoutSeconds !== undefined
      ? `${result.text}\n\n[bash timeout: requested ${timing.requestedTimeoutSeconds}s; effective ${timing.commandTimeoutSeconds}s command limit.]`
      : result.text;
  return {
    ...result,
    text,
    content: [{ type: 'text', text }],
    details: { ...result.details, timing: { ...(result.details?.timing as object), ...timing } },
  };
}
