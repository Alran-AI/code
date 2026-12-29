/** `alran ultra`: work that is too big for one agent. Every command here only reads the log of a run or sends it a message. */

import * as node from '@alran/ultra/node';
import * as policy from '@alran/ultra/policy';
import { Option, type Command } from 'commander';
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { getTuiDataDirPath } from '../runtime/data-dir.js';
import {
  alranCommandFor, askRun, drive, findRun, isDriven, keeper, openRuns, priceNote, priceOf, readRun, resumeRun, reviveRuns, runsOf, startRun, strategiesFor, tellRun, ultraProviders,
  type Run, type RunView, type StartOptions,
} from './ultra-runs.js';
import { pastRuns, type PastRun } from '@alran/ultra/node';

export interface UltraCommandOptions {
  readonly cwd?: string;
  readonly write?: (text: string) => void;
  readonly exit?: (code: number) => void;
  /** Somebody sits in front of it. Then the board is drawn in place, and questions are asked. */
  readonly interactive?: boolean;
  readonly columns?: () => number;
}

const COMMANDS = new Set(['run', 'plan', 'status', 'list', 'watch', 'ask', 'steer', 'pause', 'resume', 'stop', 'report', 'verify', 'strategies', 'autostart', 'revive', 'supervise', 'agent-host', 'help']);

/** `alran ultra "<goal>"` means `alran ultra run "<goal>"`, also with options in front of the goal. */
export function normalizeUltraArgv(argv: readonly string[]): string[] {
  const [, , command, next] = argv;
  if (command !== 'ultra' || next === undefined || COMMANDS.has(next) || next === '-h' || next === '--help') return [...argv];
  return [...argv.slice(0, 3), 'run', ...argv.slice(3)];
}

let listening = false;

/** A reader that has seen enough, like `| head`, ends the command, and not with a stack trace. The run goes on. */
function toStdout(text: string): void {
  if (!listening) {
    listening = true;
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') process.exit(0);
      throw error;
    });
  }
  process.stdout.write(text);
}

interface Look {
  readonly screenReader?: boolean;
}

export function registerUltraCommand(program: Command, options: UltraCommandOptions = {}): void {
  const cwd = options.cwd ?? process.cwd();
  const write = options.write ?? toStdout;
  const exit = options.exit ?? ((code: number) => { process.exitCode = code; });
  const interactive = options.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const columns = options.columns ?? (() => process.stdout.columns ?? 80);
  const say = (...lines: readonly string[]): void => lines.forEach((line) => write(`${line}\n`));
  const screen: Screen = { say, write, interactive, columns };

  /** Errors are sentences for the user, not stack traces. */
  const safely = <A extends readonly unknown[]>(work: (...args: A) => Promise<void> | void) => async (...args: A): Promise<void> => {
    try {
      await work(...args);
    } catch (error) {
      say(error instanceof Error ? error.message : String(error));
      exit(1);
    }
  };
  const follow = async (run: Run, look: Look): Promise<void> => exit((await watch(run, look, screen)) ? 0 : 1);

  const root = program
    .command('ultra')
    .description('Work that is too big for one agent: from a goal to a proven branch')
    .addHelpText('after', `
Start:   alran ultra "Add a CSV export to the invoice list"
Look:    alran ultra status        alran ultra watch
Talk:    alran ultra ask "Why does this take so long?"
         alran ultra steer "The export also needs the tax number"

A run works in the background and survives a closed terminal. It never changes
your branch: the result is a branch of its own, and you decide about the merge.
Commands without a run id mean the run of this project.`);

  const starting = (name: string, description: string): Command => root
    .command(name)
    .description(description)
    .argument('<goal>', 'what should be true at the end')
    .option('--budget <usd>', 'the most it may cost, in dollars', '5')
    .option('--deadline <time>', 'when it has to be over: 90m, 24h, 2d or a date')
    .option('--workers <n>', 'agents that may work at the same time; machine and providers may allow fewer', 'auto')
    .option('--strategy <name>', 'the kind of work; see them with: alran ultra strategies')
    .option('--when <command>', 'wait until this command succeeds, then start')
    .addOption(new Option('--without <parts>', 'leave out parts of Ultra, for ultra-bench').hideHelp())
    .option('--worker <models>', 'models that build, as <provider>/<model>, separated by commas (default: your default model)')
    .option('--reviewer <models>', 'models that plan, check and review (default: the same)')
    .option('--network', 'let workers and checks use the network')
    .option('--yes', 'ask nothing: take the default answers and write them down')
    .option('--allow-red-baseline', 'start even though the project’s own checks already fail before anything is built')
    .option('--detach', 'only start it; do not watch')
    .option('--screen-reader', 'full sentences instead of a board that is drawn again and again');

  type Starting = Omit<StartOptions, 'goal' | 'ask' | 'planOnly'> & Look & { readonly yes?: boolean; readonly detach?: boolean };
  const start = (planOnly: boolean) => safely(async (goal: string, { yes, detach, screenReader, ...rest }: Starting) => {
    const run = await startRun(cwd, { ...rest, goal, ask: !yes && interactive, planOnly });
    say(`Run ${run.runId} works in the background. Closing this terminal does not stop it.`);
    const note = priceNote(rest);
    if (note) say(note);
    if (!detach) await follow(run, { ...(screenReader ? { screenReader } : {}) });
  });
  starting('run', 'Start a run (the word "run" can be left out)').action(start(false));
  starting('plan', 'Only find out what has to be true and how it would be built; nothing is built').action(start(true));

  root.command('status')
    .description('Where the runs stand')
    .argument('[run]')
    .option('--screen-reader', 'full sentences instead of columns')
    .option('--json', 'for programs')
    .action(safely(async (id: string | undefined, { screenReader, json }: Look & { readonly json?: boolean }) => {
      const revived = json ? [] : await reviveRuns();
      const open = id ? [] : [...new Map([...openRuns(), ...runsOf(cwd).filter((run) => !readRun(run)?.engine.finished)].map((run) => [run.runId, run])).values()];
      const runs = id || open.length === 0 ? [findRun(cwd, id)] : open;
      const views = runs.flatMap((run) => readRun(run) ?? []);
      if (json) return say(JSON.stringify(views.map(({ run, board }) => ({ ...board, project: run.project })), null, 2));
      if (revived.length > 0) say(`${revived.map(({ runId }) => runId).join(', ')}: the background process was gone. It goes on now.`, '');
      views.forEach(({ run, board }, index) => {
        if (index > 0) say('');
        const seen = revived.includes(run) ? { ...board, status: 'running' as const } : board;
        say(...(screenReader ? policy.readBoard(seen) : policy.drawBoard(seen, Math.min(columns(), 100))), `${screenReader ? 'Run id: ' : 'Run    '}${run.runId}${run.project === cwd ? '' : `  ${run.project}`}`);
      });
    }));

  root.command('list')
    .description('Finished runs, and who built them')
    .option('--screen-reader', 'full sentences instead of columns')
    .option('--json', 'for programs')
    .action(safely(async ({ screenReader, json }: Look & { readonly json?: boolean }) => {
      const finished = pastRuns();
      if (json) return say(JSON.stringify(finished, null, 2));
      if (finished.length === 0) return say('No finished runs yet. Start one with: alran ultra "<goal>"');
      finished.forEach((run) => {
        const worker = run.worker ?? '(your default model)';
        const line = `${screenReader ? 'Run ' : ''}${run.runId}  ${worker}  ${run.status}  ${run.proven}/${run.criteria} criteria`;
        if (screenReader) {
          say(line, run.project);
        } else {
          say(line);
        }
      });
    }));

  root.command('watch')
    .description('Watch a run until it is over; it also asks you what the run wants to know')
    .argument('[run]')
    .option('--screen-reader', 'full sentences instead of a board that is drawn again and again')
    .action(safely(async (id: string | undefined, look: Look) => {
      const run = findRun(cwd, id);
      if (!isDriven(run) && !readRun(run)?.engine.finished) await drive(run);
      await follow(run, look);
    }));

  root.command('ask')
    .description('Ask something about a run; the work goes on meanwhile')
    .argument('<question>')
    .argument('[run]')
    .action(safely(async (question: string, id?: string) => {
      const run = findRun(cwd, id);
      if (interactive) say('One moment: a model reads the log of the run.');
      say(await askRun(run, question));
    }));

  root.command('steer')
    .description('Add or change something, at any time, also after the end')
    .argument('<text>')
    .argument('[run]')
    .action(safely(async (text: string, id?: string) => {
      const run = findRun(cwd, id);
      const over = readRun(run)?.engine.finished !== undefined;
      await tellRun(run, { kind: 'steer', body: text });
      say(over ? 'Understood. The run goes on with it.' : 'Understood. The run takes it in while it works.', `See what it changes with: alran ultra watch ${run.runId}`);
    }));

  root.command('pause')
    .description('Start nothing new; what is under way is finished')
    .argument('[run]')
    .action(safely(async (id?: string) => {
      const run = findRun(cwd, id);
      if (readRun(run)?.engine.finished) throw new Error(`Run ${run.runId} is over already.`);
      await tellRun(run, { kind: 'pause' });
      say(`Paused. Go on with: alran ultra resume ${run.runId}`);
    }));

  root.command('resume')
    .description('Go on: after a pause, a stop, a plan, or a limit that was reached')
    .argument('[run]')
    .option('--budget <usd>', 'a new limit for the whole run, with what is already spent')
    .option('--deadline <time>', 'a new deadline')
    .action(safely(async (id: string | undefined, limits: { readonly budget?: string; readonly deadline?: string }) => {
      const run = findRun(cwd, id);
      if (readRun(run)?.engine.finished?.status === 'succeeded') throw new Error(`Run ${run.runId} has succeeded; there is nothing left to do. To add something: alran ultra steer "..." ${run.runId}`);
      await resumeRun(run, limits);
      say(`Run ${run.runId} goes on. Watch it with: alran ultra watch ${run.runId}`);
    }));

  root.command('stop')
    .description('End a run; what is proven so far is handed over as a branch')
    .argument('[run]')
    .action(safely(async (id?: string) => {
      const run = findRun(cwd, id);
      if (readRun(run)?.engine.finished) throw new Error(`Run ${run.runId} is over already.`);
      await tellRun(run, { kind: 'stop' });
      for (const until = Date.now() + 60_000; Date.now() < until; await node.pause(300)) {
        const view = readRun(run);
        if (view?.engine.finished) return say(...policy.tellEnd(view.state, view.events));
      }
      say('It is stopping. See the end with: alran ultra status');
    }));

  root.command('report')
    .description('Everything about a run: result, proof, decisions, open points, cost')
    .argument('[run]')
    .action(safely((id?: string) => {
      const view = readRun(findRun(cwd, id));
      if (view) write(policy.report(view.state, view.engine));
    }));

  root.command('verify')
    .description('Repeat every repeatable proof on a clean copy of the result, without a model')
    .argument('[run]')
    .action(safely(async (id?: string) => {
      const run = findRun(cwd, id);
      if (interactive) say('Repeating the proof on a clean copy...');
      const found = await node.verify(run);
      if (!found) throw new Error(`Run ${run.runId} has no result yet, so there is nothing to verify.`);
      const { commit, proofs } = found;
      const bad = proofs.filter(({ ok }) => !ok);
      for (const { ok, criterion, command, reason, excerpt } of proofs) {
        say(`${ok ? 'holds ' : 'FAILS '} ${criterion ? `${criterion}  ` : ''}${command}${ok ? '' : `\n        ${reason}${excerpt ? `\n${excerpt.replaceAll(/^/gmu, '        ')}` : ''}`}`);
      }
      say('', bad.length === 0
        ? `All ${String(proofs.length)} proofs hold for commit ${commit.slice(0, 12)}.`
        : `${String(bad.length)} of ${String(proofs.length)} proofs do not hold for commit ${commit.slice(0, 12)}.`);
      const seen = readRun(run);
      const reviewed = seen ? policy.standing(seen.state).filter(({ state }) => state === 'reviewed' || state === 'yours') : [];
      if (reviewed.length > 0) say('No machine can repeat these:', ...reviewed.map(({ criterion }) => `  ${criterion.id}  ${criterion.text}`));
      exit(bad.length === 0 && proofs.length > 0 ? 0 : 1);
    }));

  root.command('strategies')
    .description('The kinds of work Ultra knows, and where to put your own')
    .action(safely(() => {
      const known = strategiesFor(cwd);
      const width = Math.max(...known.map(({ name }) => name.length)) + 2;
      say(...known.map(({ name, description, writes }) => `${name.padEnd(width)}${description}${writes ? ` (changes only ${writes.slice(0, 2).join(', ')}${writes.length > 2 ? ', ...' : ''})` : ''}`), '',
        'Your own are Markdown files in .alran/strategies/ of a project, or for all projects in', path.join(getTuiDataDirPath(), 'strategies'));
    }));

  root.command('autostart')
    .description('Let unfinished runs go on by themselves after this machine has restarted')
    .argument('<on|off>')
    .action(safely((wanted: string) => {
      if (wanted !== 'on' && wanted !== 'off') throw new Error('Say "on" or "off".');
      const service = node.autostart({ platform: process.platform, home: homedir(), argv: [...alranCommandFor(), 'ultra', 'revive'], path: process.env.PATH ?? '' });
      if (!service) throw new Error('This system is not supported. After a restart, "alran ultra status" lets the runs go on.');
      if (wanted === 'on') {
        mkdirSync(path.dirname(service.file), { recursive: true });
        node.writeAtomic(service.file, service.content);
      }
      const [manager = '', ...args] = wanted === 'on' ? service.enable : service.disable;
      const done = spawnSync(manager, args, { encoding: 'utf8' });
      if (wanted === 'off') rmSync(service.file, { force: true });
      if (wanted === 'on' && done.status !== 0) throw new Error(`The system refused it: ${(done.stderr || done.error?.message || '').trim()}`);
      say(wanted === 'on' ? 'Unfinished runs go on by themselves after a restart.' : 'Off. After a restart, "alran ultra status" lets the runs go on.');
    }));

  root.command('revive', { hidden: true }).action(safely(async () => void (await reviveRuns())));

  root.command('supervise', { hidden: true })
    .argument('<project>')
    .argument('<run>')
    .action(async (project: string, runId: string) => {
      await node.supervise({ project, runId, host: [...alranCommandFor(), 'ultra', 'agent-host'] });
    });

  root.command('agent-host', { hidden: true }).action(async () => {
    const { custom_provider: known = {} } = ultraProviders();
    await node.agentHostMain({
      alran: alranCommandFor(),
      upstream: ({ endpoint, model }) => {
        const provider = known[endpoint]?.options;
        if (!provider?.baseURL) throw new Error(`the provider ${endpoint} is not in the config any more`);
        const price = priceOf({ endpoint, model });
        return { baseURL: provider.baseURL, model, ...(provider.apiKey ? { apiKey: provider.apiKey } : {}), ...(price ? { price } : {}) };
      },
      modelConfig: ({ endpoint, model }) => known[endpoint]?.models?.[model],
      permissionFile: path.join(getTuiDataDirPath(), 'permission.json'),
    });
  });
}

/* ----------------------------------------------------------------- watch -- */

interface Screen {
  readonly say: (...lines: readonly string[]) => void;
  readonly write: (text: string) => void;
  readonly interactive: boolean;
  readonly columns: () => number;
}

/** Shows a run until it is over. Leaving it changes nothing about the run. Returns whether it went well. */
async function watch(run: Run, { screenReader }: Look, { say, write, interactive, columns }: Screen): Promise<boolean> {
  const drawn = interactive && !screenReader && process.env.TERM !== 'dumb';
  let [shown, height, told, asked, last] = [0, 0, false, false, ''];
  const wipe = (): void => {
    if (height > 0) write(`\u001B[${String(height)}A\u001B[0J`);
    height = 0;
  };
  const keep = keeper(run);
  for (; ; await node.pause(500)) {
    await keep();
    const view = readRun(run);
    if (!view) throw new Error(`There is no run ${run.runId}.`);
    const { events, state, engine } = view;
    const news = events.slice(shown).flatMap(policy.tell);
    shown = events.length;
    const board = drawn ? policy.drawBoard(view.board, Math.min(columns() - 1, 100)) : [];
    if (news.length > 0 || board.join('\n') !== last) {
      wipe();
      say(...news);
      if (!told && policy.agreed(state)) {
        say(...policy.tellContract(state));
        told = true;
      }
      if (engine.finished) return ended(view, say);
      if (drawn) {
        say('', ...board, '', 'Ctrl+C leaves; the run goes on');
        height = board.length + 3;
        last = board.join('\n');
      }
    }
    if (engine.finished) return ended(view, say);
    const { contract, input } = state;
    if (!asked && input.ask && interactive && contract.at === 'ready' && contract.contract.questions.length > 0) {
      asked = true;
      wipe();
      last = '';
      await tellRun(run, { kind: 'answer', body: await answers(contract.contract.questions, say) });
    }
  }
}

function ended({ run, state, engine, events }: RunView, say: Screen['say']): boolean {
  say(...policy.tellEnd(state, events));
  const planned = state.input.planOnly === true && !state.go;
  const contract = policy.agreed(state);
  if (planned && contract) say(...expected(policy.required(contract).length, state.input.approach?.main ?? 'build'));
  else say(`Report: ${node.runDir(run.project, run.runId).report}`);
  return engine.finished?.status === 'succeeded' || (planned && contract !== undefined);
}

/** What building will probably cost, from what earlier runs have cost here. */
function expected(criteria: number, strategy: string): readonly string[] {
  const likely = node.forecast(node.pastRuns(), { criteria, strategy });
  if (!likely) return ['How much that costs cannot be said yet: too few runs have ended on this machine.'];
  const { usd, tokens, ms, runs } = likely;
  const million = (count: number): string => (count / 1_000_000).toFixed(1);
  return [`Judging by ${String(runs)} earlier runs: $${usd.from.toFixed(2)} to $${usd.to.toFixed(2)}, ${million(tokens.from)} to ${million(tokens.to)} million tokens, ${policy.duration(ms.from)} to ${policy.duration(ms.to)}.`];
}

async function answers(questions: readonly policy.Question[], say: Screen['say']): Promise<Record<string, string>> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    say('', 'A few questions before the work starts. Enter takes the answer in brackets.');
    const given: Record<string, string> = {};
    for (const { id, question, options, preset } of questions) {
      const text = (await terminal.question(`${question}${options.length > 0 ? ` ${options.join(' / ')}` : ''} [${preset}] `)).trim();
      if (text) given[id] = text;
    }
    return given;
  } finally {
    terminal.close();
  }
}
