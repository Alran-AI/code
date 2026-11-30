import {
  ALRAN_CODE_SUPPORTED_NODE_VERSIONS,
  ALRAN_CODE_VERSION,
  supportsTuiNodeVersion,
} from '../build-info.js';
import type { RawTuiExecOptions } from '../headless/invocation.js';
import type { AlranRegion } from '@alran/config';
import { createTuiProgram, type TuiInteractiveLaunchRequest } from './program.js';
import type { AlranProviderCliRequest } from './provider-command.js';
import type { AlranPluginCliRequest, AlranSkillCliRequest } from '../plugin/contract.js';
import type { TuiDaemonCliRequest } from './daemon-command.js';
import type { TuiSessionsCliRequest } from './sessions-command.js';
import type { TuiAttachCliRequest } from './attach-command.js';
import type { SessionRelayOutput, SessionRelayTerminal } from '../session-relay/relay.js';
import { tuiErrorDiagnostic } from '../user-facing-failure.js';
import { configureTuiNetworkProxy } from './network-proxy.js';
import { consumeLoginRestartHandoff } from '../tui/login-restart-handoff.js';
import { isBackgroundSessionsEnabled, isHostedSessionEnvironment } from '../daemon/background-feature.js';
import type { SystemPromptOverrides } from './system-prompt-options.js';
import type { AlranTelemetryCliAction } from './telemetry-command.js';

const OUTPUT_DRAIN_TIMEOUT_MS = 250;
const ALRAN_CODE_PROCESS_TITLE = 'alran-code';

export interface TuiOutputStream {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  write(value: string, callback?: (error?: Error | null) => void): unknown;
  once?(event: 'error', listener: (error: Error) => void): unknown;
  off?(event: 'error', listener: (error: Error) => void): unknown;
}

export interface TuiCliProcess {
  title: string;
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly versions: { readonly node: string };
  /** TTY input; present on real processes, used by the background session relay. */
  readonly stdin?: unknown;
  readonly stdout: TuiOutputStream;
  readonly stderr: TuiOutputStream;
  exitCode?: number | string;
  exit(code: number): unknown;
}

interface LaunchTuiInput extends TuiInteractiveLaunchRequest {
  readonly version: string;
}

export interface RunTuiCliDependencies {
  readonly processRef?: TuiCliProcess;
  readonly platform?: NodeJS.Platform;
  readonly createProgram?: typeof createTuiProgram;
  readonly supportsNodeVersion?: (version: string) => boolean;
  readonly launchTui?: (input: LaunchTuiInput) => Promise<void>;
  readonly runExec?: (
    prompt: string | undefined,
    options: RawTuiExecOptions,
    version: string,
  ) => Promise<void>;
  readonly runAcp?: (
    version: string,
    lane?: string,
    systemPromptOverrides?: SystemPromptOverrides,
  ) => Promise<void>;
  readonly runLogin?: (
    region?: AlranRegion,
    openBrowser?: boolean,
    lane?: string,
    provider?: 'api-key' | 'keycloak' | 'platform',
    platformEnv?: 'dev' | 'prod',
  ) => Promise<string>;
  readonly runLogout?: (region?: AlranRegion) => Promise<string>;
  readonly runUpdate?: (
    version: string,
    options?: { readonly check?: boolean; readonly channel?: string },
  ) => Promise<void>;
  readonly runProvider?: (
    request: AlranProviderCliRequest,
    version: string,
    lane?: string,
  ) => Promise<string>;
  readonly runPlugin?: (
    request: AlranPluginCliRequest,
    version: string,
    lane?: string,
  ) => Promise<string>;
  readonly runSkills?: (request: AlranSkillCliRequest) => Promise<string>;
  readonly runTelemetry?: (
    action: AlranTelemetryCliAction,
    version: string,
    environment: NodeJS.ProcessEnv,
  ) => Promise<string> | string;
  readonly runDaemon?: (
    request: TuiDaemonCliRequest,
    version: string,
    processRef: TuiCliProcess,
  ) => Promise<number>;
  readonly runSessions?: (request: TuiSessionsCliRequest, processRef: TuiCliProcess) => Promise<number>;
  readonly runAttach?: (request: TuiAttachCliRequest, processRef: TuiCliProcess) => Promise<number>;
  readonly runBgAdopt?: (
    request: { readonly sessionId: string; readonly parentPid: number },
    processRef: TuiCliProcess,
  ) => Promise<number>;
  readonly configureNetworkProxy?: typeof configureTuiNetworkProxy;
  readonly allowStartupEnvironmentSelection?: boolean;
  readonly outputDrainTimeoutMs?: number;
}

export async function runTuiCli(dependencies: RunTuiCliDependencies = {}): Promise<void> {
  const processRef = dependencies.processRef ?? process;
  processRef.title = ALRAN_CODE_PROCESS_TITLE;
  const resumeDraftAfterLogin = consumeLoginRestartHandoff(processRef.env);
  const supportsNodeVersion =
    dependencies.supportsNodeVersion ?? ((version: string) => supportsTuiNodeVersion(version));
  if (!supportsNodeVersion(processRef.versions.node)) {
    processRef.stderr.write(
      `Alran Code supports Node.js ${ALRAN_CODE_SUPPORTED_NODE_VERSIONS}; current version is ${processRef.versions.node}.\n`,
    );
    processRef.exitCode = 1;
    return;
  }

  let completedCommandExitMode: 'force' | 'natural' | undefined;

  // Route interactive launches through the background session host: the daemon
  // owns the Session in a PTY and this process becomes a thin relay, so the
  // Session survives the terminal, SSH connection, or this process dying.
  // Returns true when the relay handled the launch; otherwise the caller runs
  // the classic in-process TUI (feature off, non-TTY, already hosted, or the
  // host could not take the Session over).
  const launchTuiThroughSessionHost = async (request: TuiInteractiveLaunchRequest): Promise<boolean> => {
    if (!isBackgroundSessionsEnabled(processRef.env, dependencies.platform ?? process.platform)) {
      return false;
    }
    if (isHostedSessionEnvironment(processRef.env)) return false;
    const stdin = processRef.stdin as (SessionRelayTerminal & { readonly isTTY?: boolean }) | undefined;
    if (stdin?.isTTY !== true) return false;
    const { runBackgroundInteractiveLaunch } = await import('./run-background-launch.js');
    const rawArgs = [...processRef.argv.slice(2)];
    if (request.lane && !rawArgs.includes('--lane')) rawArgs.push('--lane', request.lane);
    const outcome = await runBackgroundInteractiveLaunch({
      rawArgs,
      version: ALRAN_CODE_VERSION,
      ...(request.workspaceDir ? { workspaceDir: request.workspaceDir } : {}),
      stdin,
      stdout: processRef.stdout as unknown as SessionRelayOutput,
      exit: (code: number) => {
        processRef.exitCode = code;
      },
    });
    if (outcome.fallbackToInProcess) {
      processRef.stderr.write(
        `Background sessions unavailable (${outcome.fallbackReason ?? 'unknown reason'}); ` +
          'starting the in-process TUI.\n',
      );
      return false;
    }
    if (!outcome.handled) return false;
    completedCommandExitMode = 'natural';
    return true;
  };

  try {
    (dependencies.configureNetworkProxy ?? configureTuiNetworkProxy)({
      environment: processRef.env,
      writeWarning: (message) => processRef.stderr.write(`${message}\n`),
    });
    const createProgram = dependencies.createProgram ?? createTuiProgram;
    await createProgram({
      version: ALRAN_CODE_VERSION,
      allowStartupEnvironmentSelection: dependencies.allowStartupEnvironmentSelection,
      launchTui: async (request) => {
        if (await launchTuiThroughSessionHost(request)) return;
        const launchTui = dependencies.launchTui ?? defaultLaunchTui;
        await launchTui({
          version: ALRAN_CODE_VERSION,
          ...(request.initialPrompt ? { initialPrompt: request.initialPrompt } : {}),
          ...(request.model ? { model: request.model } : {}),
          ...(request.sessionId ? { sessionId: request.sessionId } : {}),
          ...(request.showSessionPicker ? { showSessionPicker: true } : {}),
          ...(request.continueLatestSession ? { continueLatestSession: true } : {}),
          ...(request.workspaceDir ? { workspaceDir: request.workspaceDir } : {}),
          ...(request.tuiMode ? { tuiMode: request.tuiMode } : {}),
          ...(request.contextMode ? { contextMode: request.contextMode } : {}),
          ...(request.ptc ? { ptc: true } : {}),
          ...(request.lane ? { lane: request.lane } : {}),
          ...(request.systemPromptOverrides ? { systemPromptOverrides: request.systemPromptOverrides } : {}),
          ...(resumeDraftAfterLogin ? { resumeDraftAfterLogin: true } : {}),
        });
        completedCommandExitMode = 'force';
      },
      runExec: async (prompt, commandOptions, lane) => {
        const runExec = dependencies.runExec ?? defaultRunExec;
        await runExec(
          prompt,
          lane ? { ...commandOptions, lane } : commandOptions,
          ALRAN_CODE_VERSION,
        );
        completedCommandExitMode = 'natural';
      },
      runAcp: async (lane, systemPromptOverrides) => {
        const runAcp = dependencies.runAcp ?? defaultRunAcp;
        await (systemPromptOverrides
          ? runAcp(ALRAN_CODE_VERSION, lane, systemPromptOverrides)
          : runAcp(ALRAN_CODE_VERSION, lane));
        completedCommandExitMode = 'natural';
      },
      runLogin: async (region, openBrowser, lane, provider, platformEnv) => {
        const runLogin = dependencies.runLogin ?? defaultRunLogin;
        processRef.stdout.write(`${await runLogin(region, openBrowser, lane, provider, platformEnv)}\n`);
        completedCommandExitMode = 'natural';
      },
      runLogout: async (region) => {
        const runLogout = dependencies.runLogout ?? defaultRunLogout;
        processRef.stdout.write(`${await runLogout(region)}\n`);
        completedCommandExitMode = 'natural';
      },
      runUpdate: async (updateOptions) => {
        completedCommandExitMode = 'natural';
        const runUpdate = dependencies.runUpdate ?? defaultRunUpdate;
        await runUpdate(ALRAN_CODE_VERSION, updateOptions);
      },
      runProvider: async (request, lane) => {
        const runProvider = dependencies.runProvider ?? defaultRunProvider;
        processRef.stdout.write(`${await runProvider(request, ALRAN_CODE_VERSION, lane)}\n`);
        completedCommandExitMode = 'natural';
      },
      runPlugin: async (request, lane) => {
        const runPlugin = dependencies.runPlugin ?? defaultRunPlugin;
        processRef.stdout.write(`${await runPlugin(request, ALRAN_CODE_VERSION, lane)}\n`);
        completedCommandExitMode = 'natural';
      },
      runSkills: async (request) => {
        const runSkills = dependencies.runSkills ?? defaultRunSkills;
        processRef.stdout.write(`${await runSkills(request)}\n`);
        completedCommandExitMode = 'natural';
      },
      runTelemetry: async (action) => {
        const runTelemetry = dependencies.runTelemetry ?? defaultRunTelemetry;
        processRef.stdout.write(await runTelemetry(action, ALRAN_CODE_VERSION, processRef.env));
        completedCommandExitMode = 'natural';
      },
      runDaemon: async (request) => {
        const runDaemon = dependencies.runDaemon ?? defaultRunDaemon;
        const code = await runDaemon(request, ALRAN_CODE_VERSION, processRef);
        if (code !== 0) processRef.exitCode = code;
        completedCommandExitMode = 'natural';
        return code;
      },
      runSessions: async (request) => {
        const runSessions = dependencies.runSessions ?? defaultRunSessions;
        const code = await runSessions(request, processRef);
        if (code !== 0) processRef.exitCode = code;
        completedCommandExitMode = 'natural';
        return code;
      },
      runAttach: async (request) => {
        const runAttach = dependencies.runAttach ?? defaultRunAttach;
        const code = await runAttach(request, processRef);
        if (code !== 0 && typeof processRef.exitCode !== 'number') processRef.exitCode = code;
        completedCommandExitMode = 'natural';
        return code;
      },
      runBgAdopt: async (request) => {
        const runBgAdopt = dependencies.runBgAdopt ?? defaultRunBgAdopt;
        const code = await runBgAdopt(request, processRef);
        if (code !== 0) processRef.exitCode = code;
        completedCommandExitMode = 'natural';
        return code;
      },
    }).parseAsync(processRef.argv, { from: 'node' });

    if (completedCommandExitMode) {
      const exitCode = typeof processRef.exitCode === 'number' ? processRef.exitCode : 0;
      await Promise.all([
        drainTuiOutput(
          processRef.stdout,
          dependencies.outputDrainTimeoutMs ?? OUTPUT_DRAIN_TIMEOUT_MS,
        ),
        drainTuiOutput(
          processRef.stderr,
          dependencies.outputDrainTimeoutMs ?? OUTPUT_DRAIN_TIMEOUT_MS,
        ),
      ]);
      if (
        (dependencies.platform ?? process.platform) === 'win32' &&
        completedCommandExitMode === 'natural'
      ) {
        processRef.exitCode = exitCode;
      } else {
        processRef.exit(exitCode);
      }
    }
  } catch (error) {
    processRef.stderr.write(`${await formatTuiCliError(error)}\n`);
    processRef.exitCode = 1;
  }
}

async function formatTuiCliError(error: unknown): Promise<string> {
  const diagnostic = tuiErrorDiagnostic(error);
  if (
    !/better[-_]sqlite3/iu.test(diagnostic) ||
    !/Could not locate the bindings file|Cannot find (?:module|package)|NODE_MODULE_VERSION|Module did not self-register/iu.test(
      diagnostic,
    )
  ) {
    return diagnostic;
  }

  const { buildAlranPackageManagerCommand, resolveAlranNpmPrefixInstall } =
    await import('../update/install-source.js');
  if (resolveAlranNpmPrefixInstall()) {
    return [
      'Alran could not load its native SQLite dependency.',
      'The Node runtime recorded by this installation no longer loads it (for example after a Homebrew Node upgrade).',
      'Reinstall with the original installer to repair this installation.',
      '',
      `Original error: ${diagnostic}`,
    ].join('\n');
  }
  const command = buildAlranPackageManagerCommand('npm-global', ALRAN_CODE_VERSION);
  return [
    'Alran could not load its native SQLite dependency.',
    'If npm reported blocked install scripts, the installation needs explicit script approval.',
    'Reinstall with the original installer. For npm installations, run:',
    `  ${command.display} --foreground-scripts`,
    '',
    `Original error: ${diagnostic}`,
  ].join('\n');
}

export function drainTuiOutput(stream: TuiOutputStream, timeoutMs: number): Promise<void> {
  if (stream.destroyed || stream.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onError = () => finish(true);
    const finish = (awaitingErrorEvent = false) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (!awaitingErrorEvent) stream.off?.('error', onError);
      resolve();
    };
    timeout = setTimeout(finish, timeoutMs);
    timeout.unref?.();
    stream.once?.('error', onError);
    try {
      stream.write('', (error) => finish(Boolean(error)));
    } catch {
      finish();
    }
  });
}

async function defaultLaunchTui(input: LaunchTuiInput): Promise<void> {
  const { launchTui } = await import('../tui/launcher.js');
  await launchTui(input);
}

async function defaultRunExec(
  prompt: string | undefined,
  options: RawTuiExecOptions,
  version: string,
): Promise<void> {
  const { runTuiExecCommand } = await import('./run-exec-command.js');
  await runTuiExecCommand(prompt, options, version);
}

async function defaultRunAcp(
  version: string,
  lane?: string,
  systemPromptOverrides?: SystemPromptOverrides,
): Promise<void> {
  const { runTuiAcpCommand } = await import('./run-acp-command.js');
  await (systemPromptOverrides
    ? runTuiAcpCommand(version, {}, lane, systemPromptOverrides)
    : runTuiAcpCommand(version, {}, lane));
}

async function defaultRunLogin(
  region?: AlranRegion,
  openBrowser = true,
  lane?: string,
  provider: 'api-key' | 'keycloak' | 'platform' = 'platform',
  platformEnv?: 'dev' | 'prod',
): Promise<string> {
  const { runTuiLogin } = await import('./auth-command.js');
  return runTuiLogin({ region, openBrowser, lane, provider, platformEnv });
}

async function defaultRunLogout(_region?: AlranRegion): Promise<string> {
  // The same sign-out as `alran auth logout`: the session is revoked at the Platform first, then
  // every local credential is removed. The message is printed by the caller.
  const { defaultAccountCommandIo, runAuthLogout } = await import('./account-commands.js');
  const io = defaultAccountCommandIo();
  await runAuthLogout({ ...io, out: () => undefined });
  return 'Logged out.';
}

async function defaultRunUpdate(
  version: string,
  updateOptions?: { check?: boolean; channel?: string },
): Promise<void> {
  const { runAlranUpdate } = await import('./update.js');
  await runAlranUpdate(version, updateOptions);
}

async function defaultRunProvider(
  request: AlranProviderCliRequest,
  version: string,
  lane?: string,
): Promise<string> {
  const { runAlranProviderCommand } = await import('./provider-command.js');
  return runAlranProviderCommand({ request, version, lane });
}

async function defaultRunPlugin(
  request: AlranPluginCliRequest,
  version: string,
  lane?: string,
): Promise<string> {
  const { runAlranPluginCommand } = await import('./plugin-command.js');
  return runAlranPluginCommand({ request, version, lane });
}

async function defaultRunSkills(request: AlranSkillCliRequest): Promise<string> {
  const { runAlranSkillCommand } = await import('./skills-command.js');
  return runAlranSkillCommand({ request });
}

async function defaultRunTelemetry(
  action: AlranTelemetryCliAction,
  version: string,
  environment: NodeJS.ProcessEnv,
): Promise<string> {
  const { runAlranTelemetryCommand } = await import('./telemetry-command.js');
  return runAlranTelemetryCommand(action, version, { environment });
}

async function defaultRunDaemon(
  request: TuiDaemonCliRequest,
  version: string,
  processRef: TuiCliProcess,
): Promise<number> {
  const io = {
    out: (message: string) => processRef.stdout.write(`${message}\n`),
    err: (message: string) => processRef.stderr.write(`${message}\n`),
  };
  if (request.action === 'internal') {
    const { runTuiDaemonCommand } = await import('./run-daemon-command.js');
    return runTuiDaemonCommand({ version });
  }
  const { prepareTuiDataDir } = await import('../runtime/data-dir.js');
  const {
    runDaemonStartCommand,
    runDaemonStatusCommand,
    runDaemonStopCommand,
  } = await import('./daemon-command.js');
  const dataDir = await prepareTuiDataDir();
  if (request.action === 'status') return runDaemonStatusCommand({ dataDir, version, io });
  if (request.action === 'start') return runDaemonStartCommand({ dataDir, version, io });
  return runDaemonStopCommand({ dataDir, force: request.force === true, io });
}

async function defaultRunSessions(request: TuiSessionsCliRequest, processRef: TuiCliProcess): Promise<number> {
  const io = {
    out: (message: string) => processRef.stdout.write(`${message}\n`),
    err: (message: string) => processRef.stderr.write(`${message}\n`),
  };
  const { prepareTuiDataDir } = await import('../runtime/data-dir.js');
  const { runSessionsListCommand, runSessionsStopCommand } = await import('./sessions-command.js');
  const dataDir = await prepareTuiDataDir();
  if (request.action === 'stop' && request.sessionId) {
    return runSessionsStopCommand({
      dataDir,
      sessionId: request.sessionId,
      force: request.force === true,
      io,
    });
  }
  return runSessionsListCommand({ dataDir, json: request.json === true, io });
}

async function defaultRunAttach(request: TuiAttachCliRequest, processRef: TuiCliProcess): Promise<number> {
  const { runAttachCommand } = await import('./attach-command.js');
  return runAttachCommand({
    version: ALRAN_CODE_VERSION,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    processRef: {
      stdin: processRef.stdin as unknown as import('node:stream').Readable,
      stdout: processRef.stdout as unknown as import('node:stream').Writable,
      stderr: processRef.stderr as unknown as import('node:stream').Writable,
    },
    exit: (code: number) => {
      processRef.exitCode = code;
    },
    ask: async (prompt: string) => promptTerminalLine(processRef, prompt),
  });
}

async function defaultRunBgAdopt(
  request: { readonly sessionId: string; readonly parentPid: number },
  processRef: TuiCliProcess,
): Promise<number> {
  const { runBgAdoptCommand } = await import('./attach-command.js');
  return runBgAdoptCommand({
    version: ALRAN_CODE_VERSION,
    sessionId: request.sessionId,
    parentPid: request.parentPid,
    print: (message: string) => processRef.stderr.write(`${message}\n`),
  });
}

/** One interactive line from the terminal, used by `alran attach` to pick a session. */
async function promptTerminalLine(
  processRef: TuiCliProcess,
  prompt: string,
): Promise<string | undefined> {
  const { createInterface } = await import('node:readline');
  const input = (processRef.stdin ?? process.stdin) as unknown as NodeJS.ReadableStream;
  const output = processRef.stdout as unknown as NodeJS.WritableStream;
  const readline = createInterface({ input, output });
  return await new Promise<string | undefined>((resolvePrompt) => {
    let settled = false;
    const finish = (answer?: string): void => {
      if (settled) return;
      settled = true;
      readline.close();
      resolvePrompt(answer);
    };
    readline.question(prompt, (answer) => finish(answer));
    readline.once('close', () => finish());
  });
}
