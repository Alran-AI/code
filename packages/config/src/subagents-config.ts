import fs from 'node:fs';

import yaml from 'js-yaml';

import { getConfigPath } from './config.js';

/**
 * The `subagents` section of config.yaml: the bounds the local runtime puts
 * around delegated child-Agent work.
 *
 * ```yaml
 * subagents:
 *   maxConcurrent: 8        # child turns running at once per runtime process
 *   maxWaitMs: 600000       # longest a task_wait may park one turn
 *   maxOutputPollMs: 30000  # longest a task_output poll may block for output
 * ```
 *
 * All three defaults are the values that used to be compiled into the
 * runtime (`MAX_CONCURRENT_SUBAGENT_TASKS`, `MAX_TASK_WAIT_MS` and the
 * 30-second output-poll clamp), so an install without this section observes
 * exactly the historical behaviour. Entries past the documented bounds are
 * clamped to the nearest bound and reported as `clamped` in
 * `policySource`; a value that is not a positive integer (a string, a
 * fraction, zero or a negative number) is ignored and the default stands.
 *
 * Like {@link readConversationStopConfig}, this reader is deliberately not
 * part of `Config` / `getConfig()`: it never throws, never caches and never
 * writes, and stop/fan-out paths read it afresh because `getConfig()` caches
 * per process. A hand edit therefore takes effect on the next admission or
 * wait instead of requiring a restart, and a write by the other client
 * process (desktop vs TUI) is never missed. Raising `maxConcurrent` never
 * disturbs work that is already queued: waiters simply admit sooner.
 */
export interface SubagentsConfig {
  /**
   * Child-Agent turns allowed to run at once in one runtime process.
   * Fan-outs beyond this keep their task ids in `queued` state until a slot
   * frees; nothing is dropped. Bounded to [1, 64]: zero would deadlock every
   * fan-out, and a very large fan-out multiplies provider load per turn.
   *
   * Default `8`.
   */
  readonly maxConcurrent: number;
  /**
   * Longest a single `task_wait` may park the owning turn, in milliseconds.
   * The caller-supplied `wait_ms` is clamped to this value. Bounded to
   * [1000, 3600000] (one second to one hour).
   *
   * Default `600000` (10 minutes).
   */
  readonly maxWaitMs: number;
  /**
   * Longest a single `task_output` poll may block waiting for new output, in
   * milliseconds. Bounded to [1000, 300000] (one second to five minutes).
   *
   * Default `30000` (30 seconds).
   */
  readonly maxOutputPollMs: number;
}

export const SUBAGENT_CONFIG_DEFAULTS: Readonly<SubagentsConfig> = Object.freeze({
  maxConcurrent: 8,
  maxWaitMs: 600_000,
  maxOutputPollMs: 30_000,
});

/** Inclusive [min, max] each key is clamped into; see {@link SubagentsConfig}. */
export const SUBAGENT_CONFIG_BOUNDS: Readonly<
  Record<keyof SubagentsConfig, readonly [number, number]>
> = Object.freeze({
  maxConcurrent: Object.freeze([1, 64] as const),
  maxWaitMs: Object.freeze([1_000, 3_600_000] as const),
  maxOutputPollMs: Object.freeze([1_000, 300_000] as const),
});

/**
 * Where a value came from: an explicit in-bounds YAML integer; the default
 * (no config file, no `subagents` section, key missing or not a usable
 * integer); clamped into bounds; or the default because the file could not
 * be read or parsed.
 */
export type SubagentsValueSource = 'explicit' | 'default' | 'clamped' | 'read_failed';

/** Why a read failed. Fixed codes only, see `SubagentsConfigRead.failure`. */
export type SubagentsReadFailure =
  | 'path_error'
  | 'read_error'
  | 'yaml_error'
  | 'not_a_mapping';

type SubagentsKey = keyof SubagentsConfig;

export interface SubagentsConfigRead extends SubagentsConfig {
  readonly policySource: Readonly<Record<SubagentsKey, SubagentsValueSource>>;
  /**
   * Keys present under `subagents` whose value is not a positive integer
   * (for example `"8"`, `1.5` or `null`). They keep the default; listing them
   * lets a user tell "I set it" apart from "it took effect".
   */
  readonly ignoredKeys?: readonly SubagentsKey[];
  /**
   * Set only when the file could not be read or parsed. Never carries parser
   * or system error text: YAML errors quote the offending source lines, and a
   * config file can hold credentials.
   */
  readonly failure?: {
    readonly reason: SubagentsReadFailure;
    /** errno code, e.g. `EACCES` or `EISDIR`. */
    readonly errorCode?: string;
    /** 1-based line of a YAML syntax error; never the line's content. */
    readonly line?: number;
  };
  /** The file that was read, when its path could be resolved. */
  readonly configPath?: string;
}

const SUBAGENT_KEYS: readonly SubagentsKey[] = [
  'maxConcurrent',
  'maxWaitMs',
  'maxOutputPollMs',
];

/**
 * Parses the subagent limits from an already parsed config document. A
 * missing `subagents` section, a section that is not a mapping, a missing
 * key and a key that is not a positive integer all mean "use the default";
 * an integer outside its bounds is clamped and marked `clamped`.
 */
export function parseSubagentsConfig(
  raw: Record<string, unknown>,
): SubagentsConfigRead {
  const section = isPlainRecord(raw.subagents) ? raw.subagents : {};
  const values: Record<SubagentsKey, number> = { ...SUBAGENT_CONFIG_DEFAULTS };
  const policySource: Record<SubagentsKey, SubagentsValueSource> = {
    maxConcurrent: 'default',
    maxWaitMs: 'default',
    maxOutputPollMs: 'default',
  };
  const ignoredKeys: SubagentsKey[] = [];
  for (const key of SUBAGENT_KEYS) {
    const value = section[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      if (value !== undefined) ignoredKeys.push(key);
      continue;
    }
    const [min, max] = SUBAGENT_CONFIG_BOUNDS[key];
    const clamped = Math.min(max, Math.max(min, value));
    values[key] = clamped;
    policySource[key] = clamped === value ? 'explicit' : 'clamped';
  }
  return { ...values, policySource, ...(ignoredKeys.length > 0 ? { ignoredKeys } : {}) };
}

/**
 * Reads the subagent limits from config.yaml, afresh on every call. Never
 * throws, never caches and never writes; every failure falls back to the
 * defaults and is described in `failure`. Synchronous on purpose: admission
 * and wait paths read it inline, and a small local file reads and parses well
 * under a millisecond. Writers replace the file atomically (write, then
 * rename), so no lock is needed: a read sees either the old or the new file.
 *
 * `configPath` defaults to `getConfigPath()`: the data directory of this
 * process, which the local runtime host pins to its own data directory when
 * it starts, so a limit always reads the file its runtime uses.
 */
export function readSubagentsConfig(configPath?: string): SubagentsConfigRead {
  let path: string;
  try {
    path = configPath ?? getConfigPath();
  } catch {
    return readFailed({ reason: 'path_error' });
  }
  let text: string;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (error) {
    const errorCode = errnoCode(error);
    // No config file at all is an ordinary install, not a failure.
    if (errorCode === 'ENOENT') return { ...parseSubagentsConfig({}), configPath: path };
    return readFailed({ reason: 'read_error', ...(errorCode ? { errorCode } : {}) }, path);
  }
  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (error) {
    const line = yamlErrorLine(error);
    return readFailed({ reason: 'yaml_error', ...(line ? { line } : {}) }, path);
  }
  if (parsed == null) return { ...parseSubagentsConfig({}), configPath: path };
  if (!isPlainRecord(parsed)) return readFailed({ reason: 'not_a_mapping' }, path);
  return { ...parseSubagentsConfig(parsed), configPath: path };
}

function readFailed(
  failure: NonNullable<SubagentsConfigRead['failure']>,
  configPath?: string,
): SubagentsConfigRead {
  return {
    ...SUBAGENT_CONFIG_DEFAULTS,
    policySource: {
      maxConcurrent: 'read_failed',
      maxWaitMs: 'read_failed',
      maxOutputPollMs: 'read_failed',
    },
    failure,
    ...(configPath ? { configPath } : {}),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function errnoCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** js-yaml reports a 0-based `mark.line`; only the number leaves this module. */
function yamlErrorLine(error: unknown): number | undefined {
  const line = (error as { mark?: { line?: unknown } } | null | undefined)?.mark?.line;
  return typeof line === 'number' && Number.isInteger(line) && line >= 0 ? line + 1 : undefined;
}
