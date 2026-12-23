/**
 * One agent, from prompt to result, in a process of its own.
 *
 * The host is what the supervisor starts detached. It owns the gateway, so the
 * agent keeps its model when the supervisor dies, and it prints one JSON result,
 * so the next supervisor finds the answer that has already been paid for.
 */

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { EffectReport, Loan, ModelChoice, Usage } from '../engine/index.js';
import { Gateway, type Trouble, type Upstream } from './gateway.js';
import { boxed, isolation, relayed, RELAY_PORT, type Isolation } from './sandbox.js';

/** What the supervisor hands over. It is written to disk, so it holds no secret. */
export interface AgentJob {
  readonly dir: string;
  /** `read`: look but not touch. `scratch`: no tools to edit, but commands may write. */
  readonly access: 'write' | 'read' | 'scratch';
  /** Without it, the agent is a normal session of Alran Code. */
  readonly system?: string;
  readonly prompt: string;
  readonly model: ModelChoice;
  readonly cap?: Usage;
  readonly timeoutMs: number;
  readonly maxSteps: number;
  readonly readable?: readonly string[];
  readonly hidden?: readonly string[];
  readonly masked?: readonly string[];
  readonly lent?: readonly Loan[];
  readonly network?: boolean;
}

export type AgentEnd =
  /** The agent said it was done. */
  | 'done'
  /** It ran into a limit; what it did until then is still there. */
  | 'timeout' | 'steps' | 'budget'
  | 'error';

export interface AgentResult {
  readonly end: AgentEnd;
  readonly text: string;
  readonly usage: Usage;
  readonly isolation: Isolation;
  readonly error?: string;
  readonly trouble?: Trouble;
}

export interface AgentHostOptions {
  /** Command that starts Alran Code. */
  readonly alran: readonly string[];
  /** Finds address and key of an endpoint in the user's own configuration. */
  readonly upstream: (choice: ModelChoice) => Upstream;
  /** Settings of this model in the user's configuration, such as its context size. */
  readonly modelConfig?: (choice: ModelChoice) => unknown;
  /** The permission rules of the user. They apply to every agent. */
  readonly permissionFile?: string;
  readonly isolation?: Isolation;
  readonly patienceMs?: number;
}

const PROVIDER = 'ultra';

/** Nothing that reaches out of the workspace, starts other agents or remembers. */
const TOOLS = {
  read: ['read', 'grep', 'glob', 'bash'],
  scratch: ['read', 'grep', 'glob', 'bash'],
  write: ['read', 'grep', 'glob', 'bash', 'write', 'edit', 'todowrite'],
} as const;

export async function hostAgent(job: AgentJob, options: AgentHostOptions): Promise<AgentResult> {
  const kind = options.isolation ?? isolation();
  // Short, because the path of a unix socket must stay below about 100 bytes.
  const scratch = mkdtempSync(path.join(tmpdir(), 'alran-ultra-'));
  const gateway = new Gateway({
    upstream: options.upstream(job.model),
    tools: TOOLS[job.access],
    timeMs: job.timeoutMs,
    ...(job.cap ? { cap: job.cap } : {}),
    ...(options.patienceMs === undefined ? {} : { patienceMs: options.patienceMs }),
  });
  try {
    const socket = path.join(scratch, 'model.sock');
    const boxedIn = kind !== 'none' && !job.network;
    const { port } = await gateway.listen(boxedIn ? socket : undefined);
    const data = path.join(scratch, 'data');
    mkdirSync(data);
    const file = (name: string, content: string): string => {
      const target = path.join(data, name);
      writeFileSync(target, content);
      return target;
    };
    const id = job.model.model;
    const reference = `custom_provider:${PROVIDER}/${id}`;
    // JSON is valid YAML, and needs no care with quoting.
    const config = file('config.yaml', JSON.stringify({
      defaultModel: reference,
      custom_provider: {
        [PROVIDER]: {
          name: 'Ultra',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          options: {
            baseURL: `http://127.0.0.1:${String(port ?? RELAY_PORT)}/v1`,
            authMode: 'api-key',
            apiKey: 'held-by-the-host',
          },
          models: { [id]: options.modelConfig?.(job.model) ?? {} },
        },
      },
    }));
    if (options.permissionFile && existsSync(options.permissionFile)) {
      copyFileSync(options.permissionFile, path.join(data, 'permission.json'));
    }
    const argv = [
      ...options.alran, 'exec',
      '--input', '-', '--input-format', 'text',
      '--output-format', 'json',
      '--config', config,
      '--model', reference,
      ...(job.system === undefined ? [] : ['--system-prompt-file', file('system.md', job.system)]),
      '--cwd', job.dir,
      // The box is the boundary. Without one, every action has to pass the reviewer.
      '--permission', kind === 'none' ? 'smart' : 'full',
      '--max-steps', String(job.maxSteps),
      '--timeout', `${String(Math.ceil(job.timeoutMs / 1_000))}s`,
      '--rate-limit', 'none',
    ];
    const home = homedir();
    const run = await capture(
      boxed(boxedIn ? relayed(argv, socket) : argv, {
        cwd: job.dir,
        home,
        path: process.env.PATH ?? '',
        writable: [scratch, ...(job.access === 'read' ? [] : [job.dir])],
        readable: [job.dir, ...options.alran.filter((part) => path.isAbsolute(part)).map(packageRoot), ...(job.readable ?? [])],
        ...(job.hidden ? { hidden: job.hidden } : {}),
        ...(job.masked ? { masked: job.masked } : {}),
        ...(job.lent ? { lent: job.lent } : {}),
        ...(job.network ? { network: true } : {}),
      }, kind),
      {
        cwd: job.dir,
        stdin: job.prompt,
        timeoutMs: job.timeoutMs + 60_000,
        // Other sessions must not be able to talk to a worker.
        env: { ...cleanEnv(process.env), ALRAN_DATA_DIR: data, ALRAN_LINK_OFF: '1' },
      },
    );
    return judge(run, gateway, kind);
  } finally {
    await gateway.close();
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** The installation a program belongs to: with its dependencies, not just its entry file. */
function packageRoot(entry: string): string {
  for (let dir = path.dirname(entry); dir !== path.dirname(dir) && dir !== homedir(); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, 'package.json')) && existsSync(path.join(dir, 'node_modules'))) return dir;
  }
  return path.dirname(entry);
}

/** What agents and checks may know about their surroundings. Keys and tokens are not part of it. */
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const known = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'NODE_OPTIONS', 'TERM', 'SHELL'];
  return {
    ...Object.fromEntries(known.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]]))),
    CI: '1',
  };
}

interface Captured {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function capture(
  argv: readonly string[],
  input: { cwd: string; stdin: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<Captured> {
  return new Promise((resolve) => {
    const [program = '', ...args] = argv;
    const child = spawn(program, args, { cwd: input.cwd, env: input.env, timeout: input.timeoutMs, killSignal: 'SIGKILL' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-20_000); });
    child.once('error', (error) => resolve({ code: 127, stdout, stderr: error.message }));
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input.stdin);
  });
}

const ENDS: Readonly<Record<number, AgentEnd>> = { 0: 'done', 6: 'timeout', 7: 'steps' };

function judge(run: Captured, gateway: Gateway, kind: Isolation): AgentResult {
  let parsed: { output?: unknown; error?: { message?: string } } = {};
  try {
    parsed = JSON.parse(run.stdout) as typeof parsed;
  } catch {
    // A killed agent prints nothing; the exit code says enough.
  }
  const end: AgentEnd = gateway.capped ? 'budget' : run.code === null ? 'timeout' : (ENDS[run.code] ?? 'error');
  // Time that passed without a single answer says nothing about the agent.
  const silent: Trouble = { status: 'outage', error: 'the endpoint did not answer in time' };
  const trouble = gateway.trouble ?? (end === 'timeout' && gateway.usage.requests === 0 ? silent : undefined);
  const text = typeof parsed.output === 'string' ? parsed.output : '';
  return {
    end,
    text,
    usage: gateway.usage,
    isolation: kind,
    ...(end === 'error' ? { error: (parsed.error?.message ?? run.stderr.trim().slice(-2_000)) || `exit ${String(run.code)}` } : {}),
    ...(trouble && end !== 'done' ? { trouble } : {}),
  };
}

/**
 * Turns a result into what the engine understands. An agent that was stopped by
 * a limit is `ok`: whether its work is good enough is for the checks to say.
 */
export function agentReport(result: AgentResult): EffectReport {
  const { trouble, usage } = result;
  if (trouble) return { usage, outcome: trouble };
  if (result.end === 'error') return { usage, outcome: { status: 'failed', error: result.error ?? 'the agent failed' } };
  return { usage, outcome: { status: 'ok', value: result } };
}

/** The body of the host process: one job on stdin, one result on stdout. */
export async function agentHostMain(options: AgentHostOptions): Promise<void> {
  let job = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) job += String(chunk);
  process.stdout.write(`${JSON.stringify(await hostAgent(JSON.parse(job) as AgentJob, options))}\n`);
}
