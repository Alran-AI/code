/**
 * The process of one run. It claims the run, does the work with the machinery
 * that exists already (an Ultra run, or `alran exec`), and writes down the end.
 */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { refTo, self, signalGroup } from './processes.js';
import { checkFolder, type Outcome, type ScheduleService } from './service.js';
import { formatDuration } from './time.js';
import type { RunRecord, Task } from './types.js';

export interface UltraLook {
  /** What happened since the given event, in words. */
  readonly lines: readonly string[];
  /** How many events have been told. */
  readonly seen: number;
  readonly paused: boolean;
  readonly ended?: { readonly ok: boolean; readonly reason: string };
  readonly usd?: number;
  readonly tokens?: number;
  readonly branch?: string;
}

export interface UltraHandle {
  look(from: number): UltraLook | undefined;
  /** Starts the run's process again when it is gone; throws when that is hopeless. */
  keep(): Promise<void>;
  stop(): Promise<void>;
}

/** Ultra, as the program that hosts the scheduler provides it. */
export interface UltraDriver {
  start(task: Task): Promise<string>;
  attach(cwd: string, runId: string): UltraHandle;
}

export interface Price {
  /** Dollars per million tokens. */
  readonly input: number;
  readonly output: number;
}

export interface RunnerHost {
  readonly ultra?: UltraDriver;
  readonly priceOf?: (model: { providerId: string; modelId: string }) => Price | undefined;
  /** Shortened by tests. */
  readonly pollMs?: number;
  readonly overrunMs?: number;
}

const POLL_MS = 1_000;
/** `alran exec` enforces the time limit itself; this long after it, it is ended from outside. */
const OVERRUN_MS = 60_000;
const KILL_GRACE_MS = 5_000;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const stamp = (): string => new Date().toISOString().slice(0, 19).replace('T', ' ');

export async function executeRun(service: ScheduleService, runId: string, host: RunnerHost): Promise<void> {
  const record = service.takeOver(runId, self());
  if (!record) return;
  const log = (line: string): void => service.store.appendLog(runId, `[${stamp()}] ${line}\n`);
  let outcome: Outcome;
  try {
    // A lost watcher only watches; the folder has been checked when it started.
    if (!record.ultraRunId) await checkFolder(record.task.cwd, 30_000);
    outcome =
      record.task.kind === 'prompt'
        ? await runPrompt(service, record, host, log)
        : await runUltra(service, record, host, log);
  } catch (error) {
    outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
  log(`${outcome.status}${outcome.error ? `: ${outcome.error}` : ''}`);
  service.finish(runId, outcome);
  // A slot is free now.
  await service.dispatch();
}

async function runUltra(
  service: ScheduleService,
  record: RunRecord,
  host: RunnerHost,
  log: (line: string) => void,
): Promise<Outcome> {
  if (!host.ultra) return { status: 'failed', error: 'Ultra is not available here.' };
  const { task } = record;
  let ultraRunId = record.ultraRunId;
  const resumed = ultraRunId !== undefined;
  if (!ultraRunId) {
    log(`starting an Ultra run in ${task.cwd}`);
    ultraRunId = await host.ultra.start(task);
    service.note(record.id, { ultraRunId });
    log(`Ultra run ${ultraRunId}; look at it with: alran ultra status ${ultraRunId}`);
  }
  const handle = host.ultra.attach(task.cwd, ultraRunId);
  let seen = resumed ? (handle.look(Number.MAX_SAFE_INTEGER)?.seen ?? 0) : 0;
  let stopping = false;
  let cost: number | undefined;
  for (;;) {
    const look = handle.look(seen);
    if (look) {
      seen = look.seen;
      for (const line of look.lines) log(line);
      const found = {
        ultraRunId,
        ...(look.usd !== undefined ? { costUsd: look.usd } : {}),
        ...(look.tokens !== undefined ? { tokens: look.tokens } : {}),
        ...(look.branch ? { branch: look.branch } : {}),
      };
      if (look.ended) {
        const status = stopping ? 'cancelled' : look.ended.ok ? 'succeeded' : 'failed';
        return { status, ...found, ...(look.ended.ok ? {} : { error: look.ended.reason }) };
      }
      if (look.paused && !stopping) {
        return { status: 'cancelled', ...found, error: `The run was paused. Go on with: alran ultra resume ${ultraRunId}` };
      }
      if (look.usd !== undefined && look.usd !== cost) {
        cost = look.usd;
        service.note(record.id, found);
      }
    }
    if (!stopping && service.cancelled(record.id)) {
      stopping = true;
      log('cancel requested; stopping the Ultra run');
      await handle.stop();
    } else {
      await handle.keep();
    }
    await sleep(host.pollMs ?? POLL_MS);
  }
}

export function execArguments(task: Task): string[] {
  return [
    'exec',
    '--cwd', task.cwd,
    '--permission', task.permission,
    '--timeout', `${Math.ceil((task.timeLimitMs ?? 0) / 1000)}s`,
    '--output-format', 'json',
    ...(task.model ? ['--model', task.model] : []),
    '--input', '-',
  ];
}

interface ExecAnswer {
  type: 'exec.result';
  status: 'succeeded' | 'failed' | 'timeout' | 'cancelled' | 'limit_exceeded';
  sessionId?: string;
  output?: unknown;
  error?: { message?: string };
  model?: { providerId: string; modelId: string };
  usage?: Record<string, number | undefined>;
}

function parseResult(stdout: string): ExecAnswer | undefined {
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const value = JSON.parse(line) as ExecAnswer;
      if (value?.type === 'exec.result') return value;
    } catch {
      // Not the result line.
    }
  }
  return undefined;
}

function spending(result: ExecAnswer, host: RunnerHost): { tokens?: number; costUsd?: number } {
  const { usage, model } = result;
  if (!usage) return {};
  const input = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  const output = usage.outputTokens ?? 0;
  const price = model && host.priceOf?.(model);
  return {
    tokens: usage.totalTokens ?? input + output,
    // Unknown prices stay unknown rather than becoming zero.
    ...(price ? { costUsd: (input * price.input + output * price.output) / 1_000_000 } : {}),
  };
}

async function runPrompt(
  service: ScheduleService,
  record: RunRecord,
  host: RunnerHost,
  log: (line: string) => void,
): Promise<Outcome> {
  const { task } = record;
  const [program = 'alran', ...first] = service.alran;
  log(`alran exec in ${task.cwd} (permission ${task.permission}, limit ${formatDuration(task.timeLimitMs ?? 0)})`);
  // A group of its own, so that everything it starts can be ended with it.
  const child = spawn(program, [...first, ...execArguments(task)], {
    env: { ...process.env, ALRAN_DATA_DIR: service.dataDir, ALRAN_SCHEDULED_RUN: record.id },
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let logged = 0;
  let midLine = false;
  const out = new StringDecoder('utf8');
  child.stdout.on('data', (chunk: Buffer) => {
    stdout = (stdout + out.write(chunk)).slice(-MAX_RESULT_BYTES);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (logged < MAX_LOG_BYTES) {
      service.store.appendLog(record.id, chunk.toString('utf8'));
      midLine = chunk.at(-1) !== 0x0a;
    }
    logged += chunk.length;
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(task.text);
  const exit = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once('error', (error) => resolve({ code: null, error }));
    child.once('close', (code) => resolve({ code }));
  });
  const ref = child.pid ? refTo(child.pid) : undefined;
  if (ref) service.note(record.id, { child: ref });

  let ending: 'cancel' | 'overrun' | 'signal' | undefined;
  let killAt = 0;
  const end = (why: NonNullable<typeof ending>): void => {
    if (ending || !ref) return;
    ending = why;
    killAt = Date.now() + KILL_GRACE_MS;
    signalGroup(ref, 'SIGTERM');
  };
  const told = (): void => end('signal');
  process.once('SIGTERM', told);
  process.once('SIGINT', told);
  const deadline = Date.now() + (task.timeLimitMs ?? 0) + (host.overrunMs ?? OVERRUN_MS);
  const watch = setInterval(() => {
    if (ending) {
      if (ref && Date.now() > killAt) signalGroup(ref, 'SIGKILL');
    } else if (service.cancelled(record.id)) end('cancel');
    else if (Date.now() > deadline) end('overrun');
  }, host.pollMs ?? POLL_MS);
  const { code, error } = await exit;
  clearInterval(watch);
  process.off('SIGTERM', told);
  process.off('SIGINT', told);
  if (midLine) service.store.appendLog(record.id, '\n');

  if (error) return { status: 'failed', error: `alran exec could not be started: ${error.message}` };
  const result = parseResult(stdout);
  const facts = {
    ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
    ...(result ? spending(result, host) : {}),
  };
  if (result?.output !== undefined && result.output !== null) {
    log(`answer:\n${typeof result.output === 'string' ? result.output : JSON.stringify(result.output)}`);
  }
  if (ending === 'cancel') return { status: 'cancelled', ...facts };
  if (ending === 'overrun') return { status: 'timeout', ...facts, error: 'It went on beyond its time limit and was ended.' };
  if (ending === 'signal') return { status: 'failed', ...facts, error: 'The process of the run was told to stop.' };
  if (!result) {
    const last = service.store.readLog(record.id, 2_000).trim().split('\n').at(-1);
    return { status: 'failed', error: `alran exec ended without a result (exit ${code ?? 'signal'}). ${last ?? ''}`.slice(0, 500) };
  }
  if (result.status === 'succeeded') return { status: 'succeeded', ...facts };
  const message = result.error?.message ?? `alran exec: ${result.status}`;
  return {
    status: result.status === 'timeout' ? 'timeout' : 'failed',
    ...facts,
    error: message.slice(0, 500),
  };
}
