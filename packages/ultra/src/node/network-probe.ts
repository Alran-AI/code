/**
 * Whether a run that asked for `--network` can really have it.
 *
 * `--network` lets the worker's sandbox share the machine's network instead of cutting it off.
 * That is a request the machine may not be able to grant: the sandbox may still seal the network
 * away, the resolver may be unreachable from inside it, or the machine may need a proxy the
 * sandbox never sees. A run that cannot have the network it was asked for should stop at the
 * start, with the reason named, instead of spending its budget discovering a dead end.
 *
 * The probe runs the same way the workers run: through `boxed()` with the machine's own isolation,
 * so what it measures is the path a worker's commands actually take, not the host's.
 */

import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { cleanEnv } from './agent-host.js';
import { boxed, isolation, type Isolation } from './sandbox.js';

/** What the probe found out about the sandbox's network. */
export interface NetworkProbeResult {
  /** The name resolved and a connection opened: the sandbox has the network it was asked for. */
  readonly ok: boolean;
  /** The name was resolved inside the sandbox. */
  readonly dns: boolean;
  /** A TCP connection was opened inside the sandbox. */
  readonly tcp: boolean;
  /** The isolation the probe ran under. */
  readonly isolation: Isolation;
  readonly host: string;
  readonly port: number;
  /** What failed, in words; absent when `ok`. */
  readonly error?: string;
}

export interface NetworkProbeOptions {
  /** The name resolved and the port connected to. GitHub stands in for "the internet": it resolves and accepts connections nearly everywhere. */
  readonly host?: string;
  readonly port?: number;
  /** How long one attempt may take, in milliseconds. */
  readonly timeoutMs?: number;
  /** The isolation to probe under; found on the machine by default. */
  readonly isolation?: Isolation;
  readonly home?: string;
  readonly path?: string;
  readonly signal?: AbortSignal;
}

const DEFAULT_HOST = 'github.com';
const DEFAULT_PORT = 443;
const DEFAULT_TIMEOUT_MS = 10_000;
/** One retry: a resolver that blinks once should not stop a run. */
const ATTEMPTS = 2;

/**
 * The program that runs inside the sandbox. It prints one JSON line and ends:
 * first the name is resolved, then a connection is opened to the resolved address.
 * Everything it says is about the sandbox, because that is what is being measured.
 */
const PROBE_PROGRAM = [
  'const dns = require("node:dns");',
  'const net = require("node:net");',
  'const host = process.argv[1];',
  'const port = Number(process.argv[2]);',
  'const budget = Math.max(1000, Number(process.argv[3]) || 10000);',
  'let socket;',
  'const finish = (result) => {',
  '  clearTimeout(deadline);',
  '  if (socket) socket.destroy();',
  '  process.stdout.write(JSON.stringify(result) + "\\n", () => process.exit(0));',
  '};',
  'const deadline = setTimeout(() => finish({ dns: false, tcp: false, error: "the probe ran out of time" }), budget + 2000);',
  'dns.lookup(host, (error, address) => {',
  '  if (error) {',
  '    finish({ dns: false, tcp: false, error: "the name " + host + " did not resolve (" + (error.code || error.message) + ")" });',
  '    return;',
  '  }',
  '  socket = net.connect({ host: address, port });',
  '  socket.setTimeout(budget);',
  '  socket.once("connect", () => finish({ dns: true, tcp: true }));',
  '  socket.once("timeout", () => finish({ dns: true, tcp: false, error: "connecting to " + host + ":" + String(port) + " ran out of time" }));',
  '  socket.once("error", (failure) => finish({ dns: true, tcp: false, error: "connecting to " + host + ":" + String(port) + " failed (" + (failure.code || failure.message) + ")" }));',
  '});',
].join('\n');

/**
 * Probes the network the way the workers will see it. Two attempts are made, because a
 * probe that fails once may only have blinked; the result of the last attempt is what
 * decides. The probe never throws: a probe that cannot even run is itself the finding.
 */
export async function probeWorkerNetwork(options: NetworkProbeOptions = {}): Promise<NetworkProbeResult> {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const kind = options.isolation ?? isolation();
  let last: NetworkProbeResult = { ok: false, dns: false, tcp: false, isolation: kind, host, port, error: 'the probe did not run' };
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (options.signal?.aborted) return { ...last, error: 'the probe was interrupted' };
    last = await attemptProbe({ host, port, timeoutMs, kind, options });
    if (last.ok) return last;
  }
  return last;
}

/** The reason a run is stopped when its sandbox cannot reach the network. */
export function networkBlockReason(result: NetworkProbeResult): string {
  const where = result.isolation === 'none' ? 'this machine' : 'the worker sandbox';
  const detail = result.error ?? `no connection to ${result.host}:${String(result.port)}`;
  return [
    `--network was asked for, but ${where} cannot reach the network: ${detail}.`,
    'The run stopped before anything was built or spent.',
    'Fix the network or the sandbox and start the run again, or start it without --network if the work does not need the network.',
  ].join(' ');
}

function attemptProbe(input: {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  readonly kind: Isolation;
  readonly options: NetworkProbeOptions;
}): Promise<NetworkProbeResult> {
  const { host, port, timeoutMs, kind, options } = input;
  const base: NetworkProbeResult = { ok: false, dns: false, tcp: false, isolation: kind, host, port };
  const argv = boxed(
    [process.execPath, '-e', PROBE_PROGRAM, host, String(port), String(timeoutMs)],
    {
      cwd: '/',
      home: options.home ?? homedir(),
      path: options.path ?? process.env.PATH ?? '',
      writable: [],
      network: true,
    },
    kind,
  );
  return new Promise<NetworkProbeResult>((resolve) => {
    let settled = false;
    const done = (result: NetworkProbeResult): void => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    const child = spawn(argv[0] as string, argv.slice(1), {
      env: cleanEnv(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
      timeout: timeoutMs + 20_000,
      killSignal: 'SIGKILL',
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      err += chunk;
    });
    child.once('error', (failure: Error) => {
      done(options.signal?.aborted
        ? { ...base, error: 'the probe was interrupted' }
        : { ...base, error: `the probe could not run: ${failure.message}` });
    });
    child.once('close', (code) => {
      const line = out.trim().split('\n').filter((row) => row.length > 0).at(-1);
      let report: { dns?: unknown; tcp?: unknown; error?: unknown } | undefined;
      try {
        report = line === undefined ? undefined : (JSON.parse(line) as { dns?: unknown; tcp?: unknown; error?: unknown });
      } catch {
        report = undefined;
      }
      if (report === undefined || typeof report.dns !== 'boolean' || typeof report.tcp !== 'boolean') {
        const reason = err.trim().split('\n').at(-1);
        done({
          ...base,
          error: `the probe did not answer (exit ${String(code)}${reason === undefined ? '' : `: ${reason.slice(0, 200)}`})`,
        });
        return;
      }
      done({
        ...base,
        ok: report.dns && report.tcp,
        dns: report.dns,
        tcp: report.tcp,
        ...(typeof report.error === 'string' ? { error: report.error } : {}),
      });
    });
  });
}