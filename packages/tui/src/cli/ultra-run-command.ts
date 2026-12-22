/**
 * Ultra 2 on the command line: `alran ultra build "<goal>"` and the hidden
 * commands its background processes consist of. The other `ultra` commands still
 * belong to the first version.
 */

import { loadConfigFromFile } from '@alran/config';
import { replay, type ModelRef } from '@alran/ultra/engine';
import * as node from '@alran/ultra/node';
import * as policy from '@alran/ultra/policy';
import { detectUltraGates, readGateSources } from '@alran/ultra';
import type { Command } from 'commander';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { getTuiDataDirPath } from '../runtime/data-dir.js';
import { alranCommandFor } from './ultra-launch.js';

interface Surface {
  readonly cwd: string;
  readonly write: (text: string) => void;
  readonly exit: (code: number) => void;
}

interface BuildOptions {
  readonly worker?: string;
  readonly reviewer?: string;
  readonly budget: string;
  readonly workers: string;
  readonly yes?: boolean;
}

const PROVIDER = /^custom_provider:([^/]+)\/(.+)$/u;

const providers = () => loadConfigFromFile(path.join(getTuiDataDirPath(), 'config.yaml'), { dataDir: getTuiDataDirPath() });

/** `custom_provider:<id>/<model>`, or just `<id>/<model>`. */
function modelRefs(list: string): readonly ModelRef[] {
  const known = providers().custom_provider ?? {};
  return list.split(',').map((entry) => {
    const text = entry.trim();
    const [, endpoint = '', model = ''] = PROVIDER.exec(text) ?? /^([^/]+)\/(.+)$/u.exec(text) ?? [];
    const provider = known[endpoint];
    if (!provider?.models?.[model]) throw new Error(`"${text}" is not a model of a provider in your config; write <provider>/<model>`);
    if ((provider.api ?? 'openai-completions') !== 'openai-completions') {
      throw new Error(`Ultra can use only providers with api "openai-completions"; ${endpoint} has "${provider.api!}"`);
    }
    return { endpoint, model };
  });
}

export function registerUltraRunCommands(root: Command, { cwd, write, exit }: Surface): void {
  root
    .command('build')
    .description('Ultra 2 (preview): from a goal to a proven branch, with checks written before the code')
    .argument('<goal>', 'what should be true at the end')
    .option('--worker <models>', 'models that build, as <provider>/<model>, separated by commas (default: your default model)')
    .option('--reviewer <models>', 'models that plan, check and review (default: the worker models)')
    .option('--budget <usd>', 'hard cost cap in USD', '5')
    .option('--workers <n>', 'agents that may work at the same time; the machine and the providers may allow fewer', '8')
    .option('--yes', 'do not ask; take the default answers and write them down')
    .action(async (goal: string, options: BuildOptions) => {
      try {
        const usd = Number(options.budget);
        if (!Number.isFinite(usd) || usd <= 0) throw new Error('--budget needs an amount above 0');
        const agents = Number(options.workers);
        if (!Number.isInteger(agents) || agents < 1) throw new Error('--workers needs a whole number above 0');
        const workers = modelRefs(options.worker ?? providers().defaultModel ?? '');
        const reviewers = options.reviewer ? modelRefs(options.reviewer) : workers;
        const gates = detectUltraGates(readGateSources(cwd));
        const estimate = { usd: usd / 20, tokens: 1_000_000, requests: 100 };
        const run = await node.createRun({
          project: cwd,
          limits: { usd, tokens: null, requests: null, deadline: null },
          setup: {
            governor: {
              endpoints: [],
              roles: { worker: workers, default: reviewers },
              agents,
              // Checks are builds and tests: they load the machine, agents mostly wait.
              checks: Math.max(1, Math.floor(availableParallelism() / 4)),
              reserve: 0.25,
            },
          },
          request: {
            goal,
            ask: !options.yes && process.stdin.isTTY === true,
            gates: [...gates.test, ...gates.lint, ...gates.build].map((command) => ({ id: command, command })),
            estimates: { work: estimate, look: estimate },
          },
        });
        const paths = node.runDir(run.project, run.runId);
        await node.launch({
          argv: [...alranCommandFor(), 'ultra', 'supervise', run.project, run.runId],
          cwd: run.project,
          log: paths.supervisorLog,
        });
        write(`Run ${run.runId} works in the background. Closing this terminal does not stop it.\n`);
        await follow(run, write, exit);
      } catch (error) {
        write(`${error instanceof Error ? error.message : String(error)}\n`);
        exit(1);
      }
    });

  root
    .command('follow', { hidden: true })
    .argument('<run>')
    .action((runId: string) => follow({ project: cwd, runId }, write, exit));

  root
    .command('supervise', { hidden: true })
    .argument('<project>')
    .argument('<run>')
    .action(async (project: string, runId: string) => {
      await node.supervise({ project, runId, host: [...alranCommandFor(), 'ultra', 'agent-host'] });
    });

  root
    .command('agent-host', { hidden: true })
    .action(async () => {
      const { custom_provider: known = {} } = providers();
      await node.agentHostMain({
        alran: alranCommandFor(),
        upstream: ({ endpoint, model }) => {
          const options = known[endpoint]?.options;
          if (!options?.baseURL) throw new Error(`the provider ${endpoint} is not in the config any more`);
          return { baseURL: options.baseURL, model, ...(options.apiKey ? { apiKey: options.apiKey } : {}) };
        },
        modelConfig: ({ endpoint, model }) => known[endpoint]?.models?.[model],
        permissionFile: path.join(getTuiDataDirPath(), 'permission.json'),
      });
    });
}

/** Prints what happens until the run ends. Leaving it changes nothing about the run. */
async function follow(run: node.KnownRun, write: Surface['write'], exit: Surface['exit']): Promise<void> {
  const paths = node.runDir(run.project, run.runId);
  const say = (lines: readonly string[]): void => lines.forEach((line) => write(`${line}\n`));
  let [told, asked] = [false, false];
  for (let shown = 0; ; await node.pause(500)) {
    const events = node.readLog(paths.events);
    if (events.length === 0) throw new Error(`there is no run ${run.runId} in this project`);
    if (events.length === shown) continue;
    say(events.slice(shown).flatMap(policy.tell));
    shown = events.length;
    const state = replay(policy.runPolicy, events).policy;
    if (!state) continue;
    if (!told && policy.agreed(state)) {
      say(policy.tellContract(state));
      told = true;
    }
    const { contract, input } = state;
    if (!asked && input.ask && process.stdin.isTTY && contract.at === 'ready' && contract.contract.questions.length > 0) {
      asked = true;
      node.send(paths.inbox, { kind: 'answer', body: await answers(contract.contract.questions, write) });
    }
    const last = events.at(-1)!;
    if (last.type === 'run.finished') {
      say(policy.tellEnd(state, events));
      exit(last.status === 'succeeded' ? 0 : 1);
      return;
    }
  }
}

async function answers(questions: readonly policy.Question[], write: Surface['write']): Promise<Record<string, string>> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    write('\nA few questions before the work starts. Enter takes the answer in brackets.\n');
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
