/**
 * What the command line and the TUI both do with Ultra runs: start one, find it,
 * read its state, send it a message. A run belongs to neither of them; it works
 * in a process of its own, and its log is the only truth.
 */

import { loadConfigFromFile } from '@alran/config';
import { detectUltraGates, readGateSources } from '@alran/ultra';
import { replay, type EngineEvent, type EngineState, type InboxMessage, type Limits, type ModelRef, type Replayed } from '@alran/ultra/engine';
import * as node from '@alran/ultra/node';
import * as policy from '@alran/ultra/policy';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { getTuiDataDirPath } from '../runtime/data-dir.js';

export type Run = node.KnownRun;

/** The command that starts this same program again. */
export function alranCommandFor(entry: string | undefined = process.argv[1]): readonly string[] {
  for (const candidate of [entry, entry && realpathOrNothing(entry)]) {
    if (candidate && /cli\.[cm]?js$/u.test(candidate) && existsSync(candidate)) return [process.execPath, candidate];
  }
  return ['alran'];
}

function realpathOrNothing(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

/* ---------------------------------------------------------------- models -- */

const PROVIDER = /^custom_provider:([^/]+)\/(.+)$/u;
const API = 'openai-completions';

export const ultraProviders = () => loadConfigFromFile(path.join(getTuiDataDirPath(), 'config.yaml'), { dataDir: getTuiDataDirPath() });

/** `custom_provider:<id>/<model>`, or just `<id>/<model>`; several with commas. */
export function modelRefs(list: string | undefined): readonly ModelRef[] {
  const known = ultraProviders().custom_provider ?? {};
  const usable = Object.entries(known).flatMap(([id, provider]) =>
    ((provider.api ?? API) === API ? Object.keys(provider.models ?? {}).map((model) => `${id}/${model}`) : []));
  const choice = usable.length === 0
    ? `Add a provider with api "${API}" to your config first.`
    : `Choose with --worker, for example: ${usable.slice(0, 5).join(', ')}`;
  if (!list?.trim()) throw new Error(`There is no default model. ${choice}`);
  return list.split(',').map((entry) => {
    const text = entry.trim();
    const [, endpoint = '', model = ''] = PROVIDER.exec(text) ?? /^([^/]+)\/(.+)$/u.exec(text) ?? [];
    if (!usable.includes(`${endpoint}/${model}`)) throw new Error(`Ultra cannot use the model "${text}". ${choice}`);
    return { endpoint, model };
  });
}

/**
 * What a model costs, as far as this machine can know: from `cost` in the config,
 * or nothing when it is marked as free or runs here. Otherwise nobody knows, and
 * the gateway counts a high price unless the endpoint itself says what a call cost.
 */
export function priceOf({ endpoint, model }: ModelRef): node.Price | undefined {
  const provider = ultraProviders().custom_provider?.[endpoint];
  const cost = provider?.models?.[model]?.cost;
  if (cost) {
    const long = cost.context_over_200k;
    const price = { input: Math.max(cost.input, long?.input ?? 0), output: Math.max(cost.output, long?.output ?? 0) };
    if (Number.isFinite(price.input) && Number.isFinite(price.output)) return price;
  }
  return model.endsWith(':free') || isLocal(provider?.options?.baseURL) ? { input: 0, output: 0 } : undefined;
}

function isLocal(url: string | undefined): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(URL.parse(url ?? '')?.hostname ?? '');
}

/** Tells the user when the budget has to work with a guess. */
export function priceNote({ worker, reviewer }: Pick<StartOptions, 'worker' | 'reviewer'>): string | undefined {
  const refs = [...modelRefs(worker ?? ultraProviders().defaultModel), ...(reviewer ? modelRefs(reviewer) : [])];
  const unknown = [...new Set(refs.filter((ref) => !priceOf(ref)).map(({ endpoint, model }) => `${endpoint}/${model}`))];
  if (unknown.length === 0) return undefined;
  const { input, output } = node.ASSUMED_PRICE;
  return `No price is known for ${unknown.join(', ')}. Unless the provider reports what a call cost, the budget counts $${String(input)} per million tokens in and $${String(output)} out. To correct that, set the real prices at the model in your config, for example cost: { input: 0.5, output: 2 }`;
}

/* ----------------------------------------------------------------- start -- */

export interface StartOptions {
  readonly goal: string;
  readonly worker?: string;
  readonly reviewer?: string;
  readonly budget?: string;
  readonly deadline?: string;
  readonly workers?: string;
  readonly strategy?: string;
  readonly when?: string;
  readonly network?: boolean;
  readonly planOnly?: boolean;
  /** Parts of Ultra to leave out, with commas. Only for `ultra-bench`. */
  readonly without?: string;
  /** Somebody is there to answer questions. */
  readonly ask: boolean;
  /** Pre-existing red tests are not a blocker; the user said so explicitly. Defaults to false. */
  readonly allowRedBaseline?: boolean;
}

/** More never helped, and the machine decides anyway. */
const MOST_AGENTS = 32;

export function parseBudget(text: string): number {
  const usd = Number(text.trim().replace(/^\$|\$$/gu, ''));
  if (text.trim() === '' || !Number.isFinite(usd) || usd <= 0) throw new Error('The budget is an amount in dollars above 0, for example 5');
  return usd;
}

function parseOmissions(text: string): readonly policy.Omission[] {
  return text.split(',').map((entry) => {
    const part = policy.OMISSIONS.find((name) => name === entry.trim());
    if (!part) throw new Error(`"${entry.trim()}" cannot be left out. Possible are: ${policy.OMISSIONS.join(', ')}`);
    return part;
  });
}

/** `24h`, `90m`, `2d`, or a date. */
export function parseDeadline(text: string, now = Date.now()): number {
  const [, amount, unit = ''] = /^(\d+(?:\.\d+)?)\s*([mhd])$/iu.exec(text.trim()) ?? [];
  const at = amount ? now + Number(amount) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[unit.toLowerCase() as 'm' | 'h' | 'd'] : Date.parse(text);
  if (!Number.isFinite(at) || at <= now) throw new Error('The deadline is a time from now, such as 90m, 24h or 2d, or a date in the future');
  return at;
}

function parseWorkers(text: string): number {
  if (text === 'auto') return MOST_AGENTS;
  const count = Number(text);
  if (!Number.isInteger(count) || count < 1) throw new Error('--workers is "auto" or a whole number above 0');
  return count;
}

export const strategiesFor = (cwd: string): readonly policy.Strategy[] =>
  node.loadStrategies([path.join(getTuiDataDirPath(), 'strategies'), path.join(cwd, '.alran', 'strategies')]);

export async function startRun(cwd: string, options: StartOptions): Promise<Run> {
  if (options.goal.trim() === '') throw new Error('Say what should be true at the end, for example: alran ultra "Add a dark mode"');
  const usd = parseBudget(options.budget ?? '5');
  const workers = modelRefs(options.worker ?? ultraProviders().defaultModel);
  const reviewers = options.reviewer ? modelRefs(options.reviewer) : workers;
  const known = strategiesFor(cwd);
  const main = options.strategy ?? (options.when ? 'watch' : 'build');
  if (!known.some(({ name }) => name === main)) throw new Error(`There is no strategy "${main}". Known are: ${known.map(({ name }) => name).join(', ')}`);
  const gates = detectUltraGates(readGateSources(cwd));
  const estimate = { usd: usd / 20, tokens: 1_000_000, requests: 100 };
  const run = await node.createRun({
    project: cwd,
    limits: { usd, tokens: null, requests: null, deadline: options.deadline ? parseDeadline(options.deadline) : null },
    setup: {
      governor: {
        endpoints: [],
        roles: { worker: workers, default: reviewers },
        agents: parseWorkers(options.workers ?? 'auto'),
        // Checks are builds and tests: they load the machine, agents mostly wait.
        checks: Math.max(1, Math.floor(availableParallelism() / 4)),
        reserve: 0.25,
      },
      ...(options.network ? { network: true } : {}),
    },
    request: {
      goal: options.goal.trim(),
      ask: options.ask,
      allowRedBaseline: options.allowRedBaseline ?? false,
      worker: workers,
      gates: [...gates.test, ...gates.lint, ...gates.build].map((command) => ({ id: command, command })),
      estimates: { work: estimate, look: estimate },
      approach: { main, known },
      ...(options.planOnly ? { planOnly: true } : {}),
      ...(options.when ? { when: options.when } : {}),
      ...(options.without ? { without: parseOmissions(options.without) } : {}),
    },
  });
  await drive(run);
  return run;
}

/** Starts the process that works on the run. If there is one already, the new one ends at once. */
export async function drive(run: Run): Promise<void> {
  await node.launch({
    argv: [...alranCommandFor(), 'ultra', 'supervise', run.project, run.runId],
    cwd: run.project,
    log: node.runDir(run.project, run.runId).supervisorLog,
  });
}

/* ------------------------------------------------------------------ read -- */

export interface RunView {
  readonly run: Run;
  readonly events: readonly EngineEvent[];
  readonly engine: EngineState;
  readonly state: policy.RunState;
  readonly board: policy.Board;
}

export const isDriven = (run: Run): boolean => node.holderOf(node.runDir(run.project, run.runId).lease) !== undefined;

/** Logs grow to many megabytes, and a board looks at them every second. */
const readers = new Map<string, { readonly log: node.LogReader; events: readonly EngineEvent[]; seen?: Replayed<policy.RunState | undefined> }>();

/** `undefined`: there is no such run, or its first line is not written yet. */
export function readRun(run: Run, now = Date.now()): RunView | undefined {
  const { events: file } = node.runDir(run.project, run.runId);
  const reader = readers.get(file) ?? { log: new node.LogReader(file), events: [] };
  readers.set(file, reader);
  const news = reader.log.news();
  if (news.length > 0) {
    reader.events = [...reader.events, ...news];
    reader.seen = replay(policy.runPolicy, news, reader.seen);
  }
  const { events } = reader;
  const { engine, policy: state } = reader.seen ?? {};
  return engine && state ? { run, events, engine, state, board: policy.board(state, engine, { now, alive: isDriven(run) }) } : undefined;
}

/** The runs of this project, newest first. */
export function runsOf(cwd: string): readonly Run[] {
  const project = projectOf(cwd);
  const dir = path.join(project, '.alran', 'ultra');
  if (!existsSync(dir)) return [];
  const started = (runId: string): number => readRun({ project, runId })?.engine.createdAt ?? 0;
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(dir, entry.name, 'events.jsonl')) && existsSync(path.join(dir, entry.name, 'setup.json')))
    .map(({ name: runId }) => ({ project, runId }))
    .sort((a, b) => started(b.runId) - started(a.runId));
}

/** Runs are kept at the top of the repository, wherever in it the user is. */
function projectOf(cwd: string): string {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return path.resolve(cwd);
  }
}

/** Runs of this machine that are not over, wherever they are. */
export const openRuns = (): readonly Run[] => new node.RunIndex().list();

/** The run that is meant: by the beginning of its id, or the only one it can be. */
export function findRun(cwd: string, id?: string): Run {
  const here = runsOf(cwd);
  if (id) {
    const all = [...new Map([...here, ...openRuns()].map((run) => [run.runId, run])).values()];
    const exact = all.find(({ runId }) => runId === id);
    const near = all.filter(({ runId }) => runId.startsWith(id) || runId.endsWith(id));
    if (exact ?? near.length === 1) return exact ?? near[0]!;
    throw new Error(near.length > 1 ? `Several runs match "${id}": ${near.map(({ runId }) => runId).join(', ')}` : `There is no run "${id}". See them with: alran ultra status`);
  }
  const open = here.filter((run) => !readRun(run)?.engine.finished);
  if (open.length > 1) throw new Error(`Several runs are under way here. Say which one: ${open.map(({ runId }) => runId).join(', ')}`);
  const run = open[0] ?? here[0];
  if (!run) throw new Error('There is no run in this project yet. Start one with: alran ultra "<goal>"');
  return run;
}

/* ------------------------------------------------------------------ talk -- */

/** Hands over a message and makes sure that somebody is there to read it. */
export async function tellRun(run: Run, message: Omit<InboxMessage, 'id'>, waitMs = 15_000): Promise<void> {
  const { inbox } = node.runDir(run.project, run.runId);
  const id = node.send(inbox, message);
  const file = path.join(inbox, `${id}.json`);
  const until = Date.now() + waitMs;
  // Whoever drives the run may be about to leave, so it is asked again.
  for (let started = 0; existsSync(file) && Date.now() < until; await node.pause(150)) {
    if (!isDriven(run) && Date.now() - started > 5_000) {
      started = Date.now();
      await drive(run);
    }
  }
  if (existsSync(file)) throw new Error(`The run has not read the message yet. It is kept and will be read. If nothing happens, look at ${node.runDir(run.project, run.runId).supervisorLog}`);
}

/**
 * For whoever watches a run: called again and again, it starts the run's
 * process anew when it is gone. A process that ends every time without getting
 * anything done is an error that has to be said, not waited out.
 */
export function keeper(run: Run, patienceMs = 10_000): () => Promise<void> {
  let [since, starts, lines] = [Date.now(), 0, 0];
  return async () => {
    const view = readRun(run);
    if (isDriven(run) || !view || view.engine.finished) {
      since = Date.now();
      return;
    }
    if (view.events.length > lines) [starts, lines] = [0, view.events.length];
    if (Date.now() - since < patienceMs) return;
    if (starts === 2) {
      throw new Error(`The process of run ${run.runId} ends every time it is started. Nothing is lost. The reason is at the end of ${node.runDir(run.project, run.runId).supervisorLog}`);
    }
    starts += 1;
    since = Date.now();
    await drive(run);
  };
}

/** Runs whose process is gone, after a crash or a restart of the machine, go on. */
export async function reviveRuns(): Promise<readonly Run[]> {
  const left = node.unattended(openRuns());
  for (const run of left) await drive(run);
  return left;
}

export async function resumeRun(run: Run, limits: { readonly budget?: string; readonly deadline?: string } = {}): Promise<void> {
  const more: Partial<Limits> = {
    ...(limits.budget ? { usd: parseBudget(limits.budget) } : {}),
    ...(limits.deadline ? { deadline: parseDeadline(limits.deadline) } : {}),
  };
  if (Object.keys(more).length > 0) node.send(node.runDir(run.project, run.runId).inbox, { kind: 'limits', body: more });
  await tellRun(run, { kind: 'resume' });
}

/** The answer to a question about the run. It comes from its log and its files. */
export async function askRun(run: Run, question: string, signal?: AbortSignal): Promise<string> {
  const view = readRun(run);
  if (!view) throw new Error(`There is no run "${run.runId}"`);
  const before = view.state.asks.length;
  await tellRun(run, { kind: 'ask', body: { question, story: view.events.flatMap(policy.tell).slice(-200).join('\n') } });
  for (; !signal?.aborted; await node.pause(500)) {
    const ask = readRun(run)?.state.asks.slice(before).find((entry) => entry.question === question);
    if (ask?.answer !== undefined) return ask.answer;
    if (ask === undefined && !isDriven(run)) break;
  }
  throw new Error('The run ended before it could answer. Ask again.');
}
