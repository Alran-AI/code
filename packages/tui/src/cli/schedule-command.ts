/** `alran schedule`: autonomous runs that start by themselves. The core is `@alran/schedule`. */
import path from 'node:path';

import {
  autostartDaemon,
  daemonLine,
  daemonLog,
  daemonStatus,
  ensureDaemon,
  executeRun,
  formatTime,
  nextText,
  runDaemon,
  runLine,
  scheduleDetails,
  scheduleLine,
  stopDaemon,
  type ScheduleInput,
  type ScheduleService,
  type ScheduleView,
} from '@alran/schedule';
import { InvalidArgumentError, type Command } from 'commander';

import { ALRAN_CODE_VERSION } from '../build-info.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';
import { expandTildeOptionValue } from './path-flags.js';
import { schedulePrice, scheduleService, scheduleUltraDriver } from './schedule-host.js';

export interface ScheduleCommandOptions {
  readonly write?: (text: string) => void;
  readonly fail?: (text: string) => void;
  readonly service?: () => Promise<ScheduleService>;
}

interface Given {
  readonly name?: string;
  readonly cwd?: string;
  readonly ultra?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly budget?: string;
  readonly timeLimit?: string;
  readonly permission?: string;
  readonly planOnly?: boolean;
  readonly network?: boolean;
  readonly at?: string;
  readonly every?: string;
  readonly cron?: string;
  readonly timezone?: string;
  readonly missed?: string;
  readonly overlap?: boolean;
  readonly maxFailures?: number;
  readonly paused?: boolean;
  readonly daemon?: boolean;
  readonly json?: boolean;
}

/** Set for the commands of a scheduled run: nobody watches it, so it may not make more work for itself. */
function refuseInsideScheduledRun(): void {
  if (process.env.ALRAN_SCHEDULED_RUN) {
    throw new Error('A scheduled run cannot create, change or start schedules. Do that yourself, outside of it.');
  }
}

function count(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new InvalidArgumentError('It is a whole number above 0.');
  return number;
}

/** Only what was named on the command line: an edit leaves the rest alone. */
export function scheduleInputFrom(given: Given): ScheduleInput {
  if (given.ultra !== undefined && given.prompt !== undefined) {
    throw new Error('A schedule runs either --ultra or --prompt.');
  }
  const input: Record<string, unknown> = {
    name: given.name,
    cwd: given.cwd === undefined ? undefined : path.resolve(expandTildeOptionValue(given.cwd)),
    ...(given.ultra !== undefined ? { kind: 'ultra', text: given.ultra } : {}),
    ...(given.prompt !== undefined ? { kind: 'prompt', text: given.prompt } : {}),
    model: given.model === '' ? null : given.model,
    budgetUsd: given.budget === '' ? null : given.budget,
    timeLimit: given.timeLimit === '' ? null : given.timeLimit,
    permission: given.permission,
    planOnly: given.planOnly,
    network: given.network,
    at: given.at,
    every: given.every,
    cron: given.cron,
    timezone: given.timezone,
    missed: given.missed,
    overlap: given.overlap,
    maxFailures: given.maxFailures,
    enabled: given.paused ? false : undefined,
  };
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

export function registerScheduleCommand(program: Command, options: ScheduleCommandOptions = {}): void {
  const say = (...lines: readonly string[]): void => {
    for (const line of lines) (options.write ?? ((text) => void process.stdout.write(text)))(`${line}\n`);
  };
  const complain = options.fail ?? ((text: string) => void process.stderr.write(`${text}\n`));
  const service =
    options.service ??
    (async () => {
      await prepareTuiDataDir();
      return scheduleService();
    });

  const safely =
    <A extends unknown[]>(work: (schedules: ScheduleService, ...args: A) => Promise<void> | void) =>
    async (...args: A): Promise<void> => {
      try {
        await work(await service(), ...args);
      } catch (error) {
        complain(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    };
  const asJson = (command: Command): boolean => command.optsWithGlobals<{ json?: boolean }>().json === true;
  const print = (value: unknown): void => say(JSON.stringify(value, null, 2));

  const root = program
    .command('schedule')
    .description('Autonomous runs that start by themselves: once, every so often, or by cron')
    .enablePositionalOptions()
    .addHelpText(
      'after',
      `
Add:     alran schedule add --ultra "Keep the tests green" --cron "0 3 * * 1-5" --budget 5
         alran schedule add --prompt "Update the changelog" --every 1d --time-limit 20m
Look:    alran schedule list       alran schedule history       alran schedule log <run>
Change:  alran schedule edit|pause|enable|run|delete <schedule>

A schedule is named by its id or its name. Runs are started by a small background
scheduler, which starts with the first schedule. After a restart of the machine it
starts with "alran schedule autostart on" or the next schedule command that needs it.`,
    );

  const described = (command: Command): Command =>
    command
      .option('--name <name>', 'what to call it (default: the first line of the text)')
      .option('--ultra <goal>', 'run Ultra with this goal')
      .option('--prompt <text>', 'run one headless turn (alran exec) with this prompt')
      .option('--model <provider/model>', 'the model; for Ultra the worker model ("" clears it)')
      .option('--budget <usd>', 'Ultra: the most one run may cost, in dollars ("" clears it)')
      .option('--time-limit <duration>', 'how long one run may take, for example 30m or 2h ("" clears it)')
      .option('--permission <mode>', 'prompts: smart (default) or full')
      .option('--plan-only', 'Ultra: only find out what has to be true and how')
      .option('--no-plan-only', 'Ultra: build as usual')
      .option('--network', 'Ultra: let workers and checks use the network')
      .option('--no-network', 'Ultra: no network')
      .option('--at <time>', 'once: "2026-12-27 09:00", an ISO time with offset, or +2h')
      .option('--every <duration>', 'at a fixed interval, at least 1m')
      .option('--cron <expression>', 'five fields: minute hour day month weekday, or @daily')
      .option('--timezone <zone>', 'IANA name, for example Europe/Berlin (default: this machine)')
      .option('--missed <what>', 'due times missed while the scheduler was off: skip or run-once')
      .option('--overlap', 'allow a run while the one before is still going')
      .option('--no-overlap', 'one run at a time')
      .option('--max-failures <n>', 'pause the schedule after this many failures in a row (default 3)', count)
      .option('--no-daemon', 'do not start the background scheduler')
      .option('--json', 'for programs');

  // "--no-x" alone would make x true by default; only what was typed counts.
  const typed = (command: Command): Given => {
    const all = command.opts<Record<string, unknown>>();
    return Object.fromEntries(
      Object.entries(all).filter(([key]) => command.getOptionValueSource(key) === 'cli'),
    ) as Given;
  };
  const withoutDaemon = (given: Given, schedules: ScheduleService): ScheduleService =>
    given.daemon === false ? scheduleService({ dataDir: schedules.dataDir, autoStart: false }) : schedules;

  const told = (schedules: ScheduleService, view: ScheduleView, verb: string, json: boolean): void => {
    if (json) return print(view);
    say(`${verb} ${view.id} "${view.name}": ${view.whenText}, next ${nextText(view)}${view.nextAt === null ? '' : ` (${view.timezone})`}.`);
    if (view.enabled) say(daemonLine(daemonStatus(schedules.dataDir)));
  };

  described(root.command('add').alias('create').description('Create a schedule'))
    .option('--cwd <path>', 'the project folder (default: this one)')
    .option('--paused', 'create it switched off')
    .action(async (_: unknown, command: Command) => {
      await safely(async (schedules) => {
        refuseInsideScheduledRun();
        const given = typed(command);
        const input = scheduleInputFrom({ ...given, cwd: given.cwd ?? process.cwd() });
        const view = await withoutDaemon(given, schedules).create(input);
        told(schedules, view, 'Created', asJson(command));
      })();
    });

  described(root.command('edit').description('Change a schedule; only what you name changes').argument('<schedule>'))
    .option('--cwd <path>', 'another project folder')
    .action(async (ref: string, _: unknown, command: Command) => {
      await safely(async (schedules) => {
        refuseInsideScheduledRun();
        const given = typed(command);
        const input = scheduleInputFrom(given);
        if (Object.keys(input).length === 0) throw new Error('Name what should change. See: alran schedule edit --help');
        const view = await withoutDaemon(given, schedules).update(ref, input);
        told(schedules, view, 'Changed', asJson(command));
      })();
    });

  root
    .command('list', { isDefault: true })
    .alias('ls')
    .description('All schedules')
    .option('--json', 'for programs')
    .action(async (_: unknown, command: Command) => {
      await safely((schedules) => {
        const overview = schedules.overview();
        if (asJson(command)) return print(overview);
        if (overview.schedules.length === 0) return say('No schedules yet. Create one with: alran schedule add --help');
        say(...overview.schedules.map(scheduleLine), '', daemonLine(overview.daemon));
      })();
    });

  const named = (name: string, description: string): Command =>
    root.command(name).description(description).argument('<schedule>').option('--json', 'for programs');

  named('show', 'Everything about one schedule').action(async (ref: string, _: unknown, command: Command) => {
    await safely((schedules) => {
      const view = schedules.get(ref);
      if (asJson(command)) return print(view);
      say(...scheduleDetails(view));
      const runs = schedules.runs(view.id, 5);
      if (runs.length) say('', 'Last runs', ...runs.map((run) => runLine(run, view.timezone)));
    })();
  });
  named('enable', 'Switch a schedule on; missed times are not made up for')
    .alias('resume')
    .action(async (ref: string, _: unknown, command: Command) => {
      await safely(async (schedules) => {
        refuseInsideScheduledRun();
        told(schedules, await schedules.setEnabled(ref, true), 'Enabled', asJson(command));
      })();
    });
  named('pause', 'Switch a schedule off; a run that is going goes on')
    .alias('disable')
    .action(async (ref: string, _: unknown, command: Command) => {
      await safely(async (schedules) => {
        const view = await schedules.setEnabled(ref, false);
        if (asJson(command)) return print(view);
        say(`Paused ${view.id} "${view.name}".`);
      })();
    });
  named('delete', 'Delete a schedule and its history')
    .alias('remove')
    .option('--force', 'also when a run is going; that run is stopped')
    .action(async (ref: string, _: unknown, command: Command) => {
      await safely((schedules) => {
        const gone = schedules.remove(ref, { force: command.opts<{ force?: boolean }>().force === true });
        if (asJson(command)) return print({ deleted: gone.id });
        say(`Deleted ${gone.id} "${gone.name}".`);
      })();
    });
  named('run', 'Start one run now, whatever the schedule says').action(async (ref: string, _: unknown, command: Command) => {
    await safely(async (schedules) => {
      refuseInsideScheduledRun();
      const run = await schedules.runNow(ref);
      if (asJson(command)) return print(run);
      if (run.status === 'failed') throw new Error(run.error ?? 'It could not be started.');
      say(
        run.status === 'queued' ? `Run ${run.id} waits for a free slot.` : `Run ${run.id} started in the background.`,
        `Watch it with: alran schedule log ${run.id}`,
      );
    })();
  });

  root
    .command('history')
    .description('Past and current runs, newest first')
    .argument('[schedule]')
    .option('-n, --limit <count>', 'how many', count, 20)
    .option('--json', 'for programs')
    .action(async (ref: string | undefined, _: unknown, command: Command) => {
      await safely((schedules) => {
        const runs = schedules.runs(ref, command.opts<{ limit: number }>().limit);
        if (asJson(command)) return print(runs);
        if (runs.length === 0) return say('No runs yet.');
        const zones = new Map(schedules.list().map((view) => [view.id, view.timezone]));
        say(...runs.map((run) => `${runLine(run, zones.get(run.scheduleId))}  ${run.task.name}`));
      })();
    });

  root
    .command('log')
    .description('The log of one run')
    .argument('<run>')
    .option('--json', 'for programs')
    .action(async (runId: string, _: unknown, command: Command) => {
      await safely((schedules) => {
        const run = schedules.run(runId);
        const log = schedules.log(runId);
        if (asJson(command)) return print({ run, log });
        say(log.trimEnd() || `Nothing has been written yet. The run is ${run.status}.`);
      })();
    });

  root
    .command('cancel')
    .description('Stop a run that waits or works')
    .argument('<run>')
    .option('--json', 'for programs')
    .action(async (runId: string, _: unknown, command: Command) => {
      await safely(async (schedules) => {
        const run = await schedules.cancel(runId);
        if (asJson(command)) return print(run);
        say(run.status === 'cancelled' ? `Cancelled ${run.id}.` : `Run ${run.id} has been asked to stop.`);
      })();
    });

  root
    .command('config')
    .description('Settings of the scheduler')
    .option('--max-parallel <n>', 'scheduled runs that may work at the same time (default 2)', count)
    .option('--json', 'for programs')
    .action(async (_: unknown, command: Command) => {
      await safely((schedules) => {
        const { maxParallel } = command.opts<{ maxParallel?: number }>();
        const settings = maxParallel === undefined ? schedules.settings() : schedules.configure({ maxParallel });
        if (asJson(command)) return print(settings);
        say(`Parallel runs: ${settings.maxParallel}`);
      })();
    });

  const daemon = root.command('daemon').description('The background scheduler that starts due runs');
  daemon
    .command('start')
    .description('Start it in the background')
    .option('--json', 'for programs')
    .action(async (_: unknown, command: Command) => {
      await safely(async (schedules) => {
        const { already, status } = await ensureDaemon({ dataDir: schedules.dataDir, alran: schedules.alran });
        if (asJson(command)) return print(status);
        say(`${already ? 'The scheduler runs already' : 'The scheduler is running'} (process ${status.pid}).`);
      })();
    });
  daemon
    .command('stop')
    .description('Stop it; runs that are going go on')
    .option('--json', 'for programs')
    .action(async (_: unknown, command: Command) => {
      await safely(async (schedules) => {
        const pid = await stopDaemon(schedules.dataDir);
        if (asJson(command)) return print({ stopped: pid ?? null });
        say(pid ? `Stopped the scheduler (process ${pid}). Runs that are going go on.` : 'The scheduler is not running.');
      })();
    });
  daemon
    .command('status')
    .description('Say whether it runs')
    .option('--json', 'for programs')
    .action(async (_: unknown, command: Command) => {
      await safely((schedules) => {
        const status = daemonStatus(schedules.dataDir);
        if (!status.running) process.exitCode = 3;
        if (asJson(command)) return print(status);
        say(daemonLine(status));
        if (status.lastTickAt) say(`Last look at the clock: ${formatTime(status.lastTickAt, 'UTC')} UTC`);
        say(`Data: ${schedules.store.root}`);
      })();
    });
  daemon
    .command('logs')
    .description('Show its log')
    .option('-n, --lines <count>', 'how many lines', count, 100)
    .option('--json', 'for programs')
    .action(async (_: unknown, command: Command) => {
      await safely((schedules) => {
        const log = daemonLog(schedules.dataDir, command.opts<{ lines: number }>().lines);
        if (asJson(command)) return print({ lines: log.split('\n') });
        say(log);
      })();
    });
  daemon
    .command('run')
    .description('Run it in this terminal')
    .action(
      safely(async (schedules) => {
        const host = scheduleService({
          dataDir: schedules.dataDir,
          autoStart: false,
          log: (line) => say(`${new Date().toISOString()} ${line}`),
        });
        await runDaemon({ dataDir: host.dataDir, version: ALRAN_CODE_VERSION, write: say, tick: () => host.tick() });
        // Handles of the runtime would keep this process alive.
        process.exit(0);
      }),
    );

  root
    .command('autostart')
    .description('Start the scheduler with your user session (systemd user unit)')
    .argument('<on|off>')
    .option('--json', 'for programs')
    .action(async (wanted: string, _: unknown, command: Command) => {
      await safely(async (schedules) => {
        if (wanted !== 'on' && wanted !== 'off') throw new Error('Say "on" or "off".');
        const file = await autostartDaemon({ on: wanted === 'on', alran: schedules.alran, dataDir: schedules.dataDir, env: process.env });
        if (asJson(command)) return print({ autostart: wanted === 'on', unit: file });
        say(
          wanted === 'on'
            ? `The scheduler starts with your session and is starting now (${file}). API keys that live only in your shell environment are not known to it.`
            : 'Autostart is off.',
        );
      })();
    });

  root
    .command('run-one', { hidden: true })
    .argument('<run>')
    .action(
      safely(async (schedules, runId: string) => {
        await executeRun(scheduleService({ dataDir: schedules.dataDir, autoStart: false }), runId, {
          ultra: scheduleUltraDriver,
          priceOf: schedulePrice,
        });
        process.exit(0);
      }),
    );
}
