#!/usr/bin/env node
/**
 * ultra-bench: is Ultra worth it?
 *
 *   node scripts/ultra-bench/run.mjs --task bank --arm single,ultra --worker <provider>/<model> --budget 0.5
 *   node scripts/ultra-bench/run.mjs --show results.jsonl
 *
 * Every trial gets a fresh project, the same models, the same budget and the same
 * deadline. The contestant is one normal agent of Alran Code or a run of Ultra. A
 * grader that no agent sees looks at a copy of the result. One line per trial goes
 * to the results file; nothing is averaged away.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { startProxy } from './proxy.mjs';
import { table } from './table.mjs';
import { TASKS } from './tasks.mjs';

const { values: args } = parseArgs({
  options: {
    task: { type: 'string', default: 'assumption' },
    arm: { type: 'string', default: 'single,ultra' },
    worker: { type: 'string' },
    reviewer: { type: 'string' },
    budget: { type: 'string', default: '0.5' },
    minutes: { type: 'string', default: '120' },
    times: { type: 'string', default: '1' },
    without: { type: 'string' },
    alran: { type: 'string', default: fileURLToPath(new URL('../../dist/cli.js', import.meta.url)) },
    dir: { type: 'string', default: path.join(process.cwd(), 'ultra-bench') },
    show: { type: 'string' },
  },
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const git = (cwd, ...rest) => execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', ...rest], { cwd, encoding: 'utf8' });

/** The providers of the chosen models, from the user's own config. Keys stay in this process. */
function chosen(models) {
  const file = path.join(process.env.ALRAN_DATA_DIR || path.join(homedir(), '.alran'), 'config.yaml');
  const known = parse(readFileSync(file, 'utf8')).custom_provider ?? {};
  const providers = {};
  for (const reference of models) {
    const [, id = '', model = ''] = /^([^/]+)\/(.+)$/u.exec(reference) ?? [];
    const provider = known[id];
    const settings = provider?.models?.[model];
    if (!settings) throw new Error(`the config has no model ${reference}`);
    providers[id] ??= { baseURL: provider.options.baseURL, apiKey: provider.options.apiKey, models: {} };
    providers[id].models[model] = settings;
  }
  return providers;
}

/** A data directory in which the same models are reached through the proxy, and no key exists. */
function dataDir(dir, providers, proxy) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'config.yaml'), JSON.stringify({
    custom_provider: Object.fromEntries(Object.entries(providers).map(([id, { models }]) => [id, {
      name: id, kind: 'custom', enabled: true, api: 'openai-completions',
      options: { baseURL: proxy.url(id), authMode: 'api-key', apiKey: 'held-by-the-bench' },
      // Free here, because the address is local. What the provider reports is counted anyway.
      models,
    }])),
  }));
  return dir;
}

/** Runs a command to its end, or to the deadline of the trial. */
function run(argv, { cwd, env, input = '', until, started }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGTERM'), Math.max(0, until - Date.now()));
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4_000); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    started?.(child);
  });
}

/** One normal agent. Somebody who starts it again after a crash is counted as help. */
async function single(trial) {
  const { project, env, until, task, models, alran } = trial;
  const [, endpoint, model] = /^([^/]+)\/(.+)$/u.exec(models.worker[0]);
  let help = 0;
  let steer = task.steer;
  let last;
  let mute = 0;
  for (let round = 1; Date.now() < until; round += 1) {
    const job = {
      dir: project,
      access: 'write',
      prompt: round === 1 ? task.goal : `${task.goal}\n\nAn earlier session was interrupted. Its files are here; go on from there.${trial.said ? `\n\n${trial.said}` : ''}`,
      model: { role: 'worker', endpoint, model },
      timeoutMs: until - Date.now(),
      maxSteps: 1_000,
    };
    const before = trial.requests();
    const { stdout, stderr } = await run([alran, 'ultra', 'agent-host'], { cwd: project, env, input: JSON.stringify(job), until: until + 60_000, started: (child) => { trial.victims = () => [child.pid]; } });
    try {
      last = JSON.parse(stdout);
    } catch {
      last = { end: 'error', error: stderr.slice(-300) || 'killed' };
    }
    // An agent that ends three times in a row without one model request is broken,
    // not unlucky: starting it again changes nothing.
    mute = trial.requests() === before && !last.trouble ? mute + 1 : 0;
    if (mute === 3) break;
    if (last.end === 'done' && (!steer || trial.said)) break;
    if (last.end === 'done') {
      // The user reads the answer and says the one thing they forgot.
      trial.said = steer;
      steer = undefined;
      continue;
    }
    if (last.trouble?.status === 'unusable' || last.end === 'budget' || last.end === 'timeout') break;
    help += 1;
    if (steer) [trial.said, steer] = [steer, undefined];
    await pause(15_000);
  }
  return { status: last?.end ?? 'timeout', help, tree: project, ...(last?.error ? { error: last.error.slice(0, 300) } : {}) };
}

const eventsOf = (project) => {
  const root = path.join(project, '.alran', 'ultra');
  const [runId] = existsSync(root) ? readdirSync(root).filter((name) => existsSync(path.join(root, name, 'events.jsonl'))) : [];
  if (!runId) return { events: [] };
  const lines = readFileSync(path.join(root, runId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean);
  return { runId, dir: path.join(root, runId), events: lines.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }) };
};

/** A run of Ultra, started and watched like a user would. */
async function ultra(trial) {
  const { project, env, until, task, models, alran, budget, scratch } = trial;
  const options = [
    '--budget', String(budget), '--deadline', `${Math.ceil((until - Date.now()) / 60_000)}m`, '--yes',
    '--worker', models.worker.join(','), '--reviewer', models.reviewer.join(','),
    ...(args.without ? ['--without', args.without] : []),
  ];
  const ended = () => eventsOf(project).events.some(({ type }) => type === 'run.finished');
  trial.victims = () => {
    const { dir } = eventsOf(project);
    if (!dir) return [];
    const lease = JSON.parse(readFileSync(path.join(dir, 'lease.json'), 'utf8'));
    const hosts = readdirSync(path.join(dir, 'effects')).flatMap((name) => {
      const [pid, exit] = ['pid', 'exit'].map((file) => path.join(dir, 'effects', name, file));
      return existsSync(pid) && !existsSync(exit) ? [Number(readFileSync(pid, 'utf8'))] : [];
    });
    return [lease.pid, ...hosts];
  };
  let steered = !task.steer;
  const steering = setInterval(() => {
    // Once somebody builds, the user remembers something.
    if (steered || !eventsOf(project).events.some(({ type, action }) => type === 'effect.intent' && action?.kind === 'work')) return;
    steered = true;
    run([alran, 'ultra', 'steer', task.steer], { cwd: project, env, until });
  }, 5_000);
  let help = 0;
  let out = await run([alran, 'ultra', 'run', task.goal, ...options], { cwd: project, env, until: until + 5 * 60_000 });
  while (!ended() && Date.now() < until && help < 20) {
    // Only when even the watching command gave up.
    help += 1;
    await pause(15_000);
    out = await run([alran, 'ultra', 'watch'], { cwd: project, env, until: until + 5 * 60_000 });
  }
  clearInterval(steering);
  const { runId, events } = eventsOf(project);
  const status = events.findLast(({ type }) => type === 'run.finished')?.status ?? 'timeout';
  const branch = `ultra/${runId}`;
  const tree = path.join(scratch, 'result');
  const delivered = runId && git(project, 'branch', '--list', branch).trim() !== '';
  execFileSync('git', ['clone', '-q', '--branch', delivered ? branch : 'main', project, tree]);
  return { status, help, tree, workers: together(events), ...(status === 'succeeded' ? {} : { error: out.stdout.slice(-300) }) };
}

/** The most workers that were at work in the same moment. */
export function together(events) {
  const open = new Set();
  let most = 0;
  for (const { type, action, key } of events) {
    if (type === 'effect.intent' && action.kind === 'work') open.add(action.key);
    if (type === 'effect.result') open.delete(key);
    most = Math.max(most, open.size);
  }
  return most;
}

/** Kills a process of the trial now and then. Only pids that the trial itself names. */
function killer(trial, everyMs) {
  let kills = 0;
  const timer = setInterval(() => {
    let victims = [];
    try {
      victims = trial.victims?.() ?? [];
    } catch {
      // Caught between two files; the next time will do.
    }
    const victim = victims.filter((pid) => Number.isInteger(pid) && pid > 1)[kills % Math.max(1, victims.length)];
    if (!victim) return;
    try {
      process.kill(victim, 'SIGKILL');
      kills += 1;
    } catch {
      // It has just ended by itself.
    }
  }, everyMs);
  return { stop: () => clearInterval(timer), kills: () => kills };
}

async function trial(name, arm, number, models, results) {
  const task = TASKS[name];
  const id = `${new Date().toISOString().slice(0, 19).replace(/[-:T]/gu, '')}-${name}-${arm}`;
  const scratch = path.join(path.resolve(args.dir), id);
  const [project, cache] = [path.join(scratch, 'project'), path.join(path.resolve(args.dir), 'cache')];
  mkdirSync(project, { recursive: true });
  await task.prepare(project, { cache });
  git(project, 'init', '-q', '-b', 'main');
  git(project, 'add', '.');
  git(project, 'commit', '-qm', 'start');

  const budget = Number(args.budget);
  const proxy = await startProxy({ providers: chosen([...models.worker, ...models.reviewer]), limit: budget, faults: task.faults && { ...task.faults, seed: number } });
  const data = dataDir(path.join(scratch, 'data'), chosen([...models.worker, ...models.reviewer]), proxy);
  const started = Date.now();
  const state = { requests: () => proxy.used.requests, project, scratch, task, models, budget, until: started + Number(args.minutes) * 60_000, alran: path.resolve(args.alran), env: { ...process.env, ALRAN_DATA_DIR: data } };
  const chaos = task.killEveryMs ? killer(state, task.killEveryMs) : undefined;
  let outcome;
  try {
    outcome = await (arm === 'single' ? single(state) : ultra(state));
  } finally {
    chaos?.stop();
    proxy.close();
  }
  const { tree, ...how } = outcome;
  const minutes = Math.round((Date.now() - started) / 6_000) / 10;
  // The grader gets a copy, so that the result can be looked at afterwards.
  const graded = path.join(scratch, 'graded');
  cpSync(tree, graded, { recursive: true, filter: (from) => !/\/(\.git|\.alran)$/u.test(from) });
  const grade = await task.grade(graded, { cache, scratch, steered: task.steer !== undefined });
  // Nothing was asked of any model, so nothing was measured.
  if (proxy.used.requests === 0) throw new Error(`no model was ever called: ${outcome.error ?? outcome.status}`);
  const line = {
    task: name, arm, ...(args.without && arm === 'ultra' ? { without: args.without } : {}), number, ...grade, ...how, minutes, ...proxy.used,
    ...(chaos ? { kills: chaos.kills() } : {}), budget, models, id, at: new Date(started).toISOString(),
  };
  appendFileSync(results, `${JSON.stringify(line)}\n`);
  console.log(JSON.stringify(line));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (args.show) {
    console.log(table(readFileSync(args.show, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))));
  } else {
    if (spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true']).status !== 0) throw new Error('the graders run what a model wrote, and need bwrap to do that safely');
    if (!args.worker) throw new Error('name the models with --worker <provider>/<model>');
    const list = (text) => text.split(',').map((entry) => entry.trim()).filter(Boolean);
    const models = { worker: list(args.worker), reviewer: list(args.reviewer ?? args.worker) };
    mkdirSync(args.dir, { recursive: true });
    const results = path.join(args.dir, 'results.jsonl');
    for (let number = 1; number <= Number(args.times); number += 1) {
      for (const name of list(args.task)) {
        if (!TASKS[name]) throw new Error(`there is no task ${name}; known are ${Object.keys(TASKS).join(', ')}`);
        for (const arm of list(args.arm)) await trial(name, arm, number, models, results);
      }
    }
    console.log(table(readFileSync(results, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))));
  }
}
