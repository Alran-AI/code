/** `alran web`: the local web control center. The server lives in `@alran/web`. */
import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { Command } from 'commander';

import { ALRAN_CODE_VERSION } from '../build-info.js';
import { prepareTuiDataDir } from '../runtime/data-dir.js';

interface StartOptions {
  readonly host?: string;
  readonly port?: string;
  readonly foreground?: boolean;
}

async function load() {
  const [web, ultra, node, commands] = await Promise.all([
    import('@alran/web'),
    import('./ultra-runs.js'),
    import('@alran/ultra/node'),
    import('./ultra-runs.js').then((module) => module.alranCommandFor()),
  ]);
  const control: import('@alran/web').UltraControl = {
    runsOf: ultra.runsOf,
    openRuns: ultra.openRuns,
    read: (run) => ultra.readRun(run),
    isDriven: ultra.isDriven,
    holderPid: (run) => node.holderOf(node.runDir(run.project, run.runId).lease)?.pid,
    start: (cwd, options) => ultra.startRun(cwd, options),
    tell: (run, message) => ultra.tellRun(run, message),
    ask: (run, question) => ultra.askRun(run, question),
    resume: (run) => ultra.resumeRun(run),
    verify: (run) => node.verify(run),
  };
  return { web, control, alran: commands };
}

/** The built browser app lies beside the CLI bundle. */
function assetsDirectory(): string {
  const override = process.env.ALRAN_WEB_ASSETS;
  if (override) return override;
  return path.join(path.dirname(realpathSync(process.argv[1] ?? '.')), 'web');
}

export function registerWebCommand(program: Command): void {
  const say = (line: string): void => void process.stdout.write(`${line}\n`);
  const safely =
    <A extends unknown[]>(work: (...args: A) => Promise<void>) =>
    async (...args: A): Promise<void> => {
      try {
        await work(...args);
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      }
    };
  const listening = (command: Command): Command =>
    command
      .option('--host <address>', 'address to listen on (default 127.0.0.1, or ALRAN_WEB_HOST, or web.host)')
      .option('--port <number>', 'port (default 4747, or ALRAN_WEB_PORT, or web.port)');

  const start = async (options: StartOptions): Promise<void> => {
    const { web, control, alran } = await load();
    const dataDir = await prepareTuiDataDir();
    const settings = web.resolveSettings(options, process.env, dataDir);
    if (options.foreground) {
      await web.serveForeground(
        {
          dataDir,
          host: settings.host,
          port: settings.port,
          version: ALRAN_CODE_VERSION,
          assetsDir: assetsDirectory(),
          alran,
          ultra: control,
          log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
        },
        say,
      );
      // The runtime keeps handles open that would keep this process alive.
      process.exit(0);
    }
    const { state, already } = await web.startBackground({
      dataDir,
      settings,
      alran,
      env: process.env,
    });
    if (already) say('alran web is running already.');
    else if (settings.port !== 0 && state.port !== settings.port) {
      say(`Port ${settings.port} is taken. Using ${state.port}.`);
    }
    say(`Open ${web.loginUrl(dataDir, state)}`);
    if (!already) say('It runs in the background. Stop it with: alran web stop');
  };

  const root = listening(
    program.command('web').description('Control every Alran agent on this machine in the browser'),
  )
    .enablePositionalOptions()
    .option('--foreground', 'stay in this terminal and print the log')
    .action(safely(start));

  root
    .command('status')
    .description('Say whether the web server runs')
    .action(
      safely(async () => {
        const { web } = await load();
        const dataDir = await prepareTuiDataDir();
        const state = web.running(dataDir);
        if (!state) {
          say('alran web is not running.');
          process.exitCode = 3;
          return;
        }
        say(`alran web ${state.version} is running (process ${state.pid}) on ${state.host}:${state.port}.`);
        say(`Data: ${dataDir}`);
        say(`Token: ${web.tokenFile(web.webDirectory(dataDir))}`);
      }),
    );

  root
    .command('stop')
    .description('Stop the web server; sessions and runs stay')
    .action(
      safely(async () => {
        const { web } = await load();
        const stopped = await web.stopRunning(await prepareTuiDataDir());
        say(stopped ? `Stopped alran web (process ${stopped.pid}).` : 'alran web is not running.');
      }),
    );

  listening(root.command('restart').description('Stop the web server and start it again')).action(
    safely(async (options: StartOptions) => {
      const { web } = await load();
      const dataDir = await prepareTuiDataDir();
      const before = await web.stopRunning(dataDir);
      await start({
        ...(before ? { host: before.host, port: String(before.wantedPort) } : {}),
        ...options,
      });
    }),
  );

  root
    .command('logs')
    .description('Show the log of the web server')
    .option('-n, --lines <count>', 'how many lines', '100')
    .action(
      safely(async (options: { lines: string }) => {
        const { web } = await load();
        say(web.tailLog(await prepareTuiDataDir(), Math.max(1, Number(options.lines) || 100)));
      }),
    );

  root
    .command('url')
    .description('Print the address with the login token')
    .action(
      safely(async () => {
        const { web } = await load();
        const dataDir = await prepareTuiDataDir();
        const state = web.running(dataDir);
        if (!state) throw new Error('alran web is not running. Start it with: alran web');
        say(web.loginUrl(dataDir, state));
      }),
    );

  root
    .command('autostart')
    .description('Start the web server with your user session (systemd)')
    .argument('<on|off>')
    .action(
      safely(async (wanted: string) => {
        if (wanted !== 'on' && wanted !== 'off') throw new Error('Say "on" or "off".');
        const { web, alran } = await load();
        const dataDir = await prepareTuiDataDir();
        const settings = web.resolveSettings({}, process.env, dataDir);
        // The service becomes the one instance.
        if (wanted === 'on') await web.stopRunning(dataDir);
        const file = web.autostart({ on: wanted === 'on', alran, settings, dataDir, env: process.env });
        say(
          wanted === 'on'
            ? `alran web starts with your session and is starting now (${file}). Print its address with: alran web url`
            : 'Autostart is off.',
        );
      }),
    );
}
