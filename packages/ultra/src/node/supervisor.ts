/** Creates runs and drives them: the engine with the policy of a whole run on a real machine. */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Engine, replay, type EndpointProbe, type EngineEnd, type GovernorConfig, type Limits } from '../engine/index.js';
import { report, runPolicy, type RunInput } from '../policy/index.js';
import { FileLog } from './file-log.js';
import { Git } from './git.js';
import { remember } from './history.js';
import { FileInbox } from './inbox.js';
import { leafExecutors } from './leaf-executors.js';
import { acquireLease } from './lease.js';
import { agentCapacity } from './machine.js';
import { networkBlockReason, probeWorkerNetwork, type NetworkProbeResult } from './network-probe.js';
import { Processes } from './processes.js';
import { readJson, runDir, RunIndex, ultraHome, writeAtomic, type KnownRun } from './run-dir.js';
import { SystemWaker } from './waker.js';
import { Worktrees } from './worktrees.js';

/** What a supervisor needs to know besides the log. The run may outlive the command that made it. */
export interface RunSetup {
  readonly governor: GovernorConfig;
  readonly network?: boolean;
}

export async function createRun(input: {
  readonly project: string;
  readonly request: Omit<RunInput, 'base'>;
  readonly limits: Limits;
  readonly setup: RunSetup;
  readonly home?: string;
  readonly now?: number;
}): Promise<KnownRun> {
  const now = input.now ?? Date.now();
  const git = new Git(input.project);
  const project = await git.run(['rev-parse', '--show-toplevel']);
  const base = await git.run(['rev-parse', '--verify', 'HEAD^{commit}']);
  const day = new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
  const run = { runId: `${day}-${randomBytes(3).toString('hex')}`, project };
  const paths = runDir(project, run.runId);
  mkdirSync(paths.inbox, { recursive: true });
  // The state of runs is nobody's change.
  const ignore = path.join(path.dirname(paths.root), '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  writeAtomic(path.join(paths.root, 'setup.json'), JSON.stringify(input.setup, null, 2));
  const log = new FileLog(paths.events);
  log.append({ type: 'run.created', runId: run.runId, limits: input.limits, input: { ...input.request, base } satisfies RunInput }, now);
  log.close();
  new RunIndex(input.home).add(run);
  return run;
}

/** Drives a run until it ends. `undefined`: somebody else is already doing it. */
export async function supervise(input: KnownRun & {
  /** Command of the agent host. */
  readonly host: readonly string[];
  readonly probe?: EndpointProbe;
  /** Checks that a run which asked for `--network` can really have it; handed in by tests. */
  readonly networkProbe?: (signal?: AbortSignal) => Promise<NetworkProbeResult>;
  readonly home?: string;
  readonly signal?: AbortSignal;
}): Promise<EngineEnd | undefined> {
  const { project, runId } = input;
  const home = input.home ?? ultraHome();
  const paths = runDir(project, runId);
  const setup = readJson(path.join(paths.root, 'setup.json')) as RunSetup | undefined;
  if (!setup) throw new Error(`the run ${runId} has no setup.json`);
  const release = acquireLease(paths.lease);
  if (!release) return undefined;
  const log = new FileLog(paths.events);
  try {
    const inbox = new FileInbox(paths.inbox);
    // `--network` asks the machine for something the sandbox may not be able to give. Check
    // before the first model call, and again when a new inbox message reopens a finished run.
    // Otherwise a previously blocked run could resume without the network it was promised.
    const finished = log.read().some((event) => event.type === 'run.finished');
    if (setup.network && !input.signal?.aborted && (!finished || inbox.list().length > 0)) {
      const probe = await (input.networkProbe ?? ((signal?: AbortSignal) => probeWorkerNetwork({ signal })))(input.signal);
      if (!probe.ok && !input.signal?.aborted) {
        log.append({ type: 'run.finished', status: 'blocked', reason: networkBlockReason(probe) }, Date.now());
      }
    }
    const root = path.join(home, 'workspaces', runId);
    const workspaces = new Worktrees({ repository: project, root, processes: new Processes(paths.effects) });
    const engine: Engine<unknown> = new Engine({
      log,
      policy: runPolicy as never,
      clock: { now: Date.now },
      waker: new SystemWaker({ cwd: project }),
      inbox,
      // Without a cheaper way to find out, the next real call is the probe.
      probe: input.probe ?? { probe: () => Promise.resolve(true) },
      governor: () => ({
        ...setup.governor,
        agents: agentCapacity({ wanted: setup.governor.agents, inFlight: inFlight() }),
      }),
      pid: process.pid,
      executors: leafExecutors({
        workspaces,
        git: new Git(project),
        host: input.host,
        judges: path.join(paths.root, 'judges'),
        // Logs of other agents and the run itself. Its own output is written by the host.
        hidden: [paths.root],
        ...(setup.network ? { network: true } : {}),
      }),
    });
    const inFlight = (): number =>
      [...engine.state.effects.values()].filter(({ status, action }) => status === 'running' && action.slot === 'agent').length;
    const end = await engine.run(input.signal);
    if (end.status !== 'interrupted') {
      await workspaces.clear();
      rmSync(root, { recursive: true, force: true });
      const { engine: ended, policy: state } = replay(runPolicy, log.read());
      if (state) {
        writeAtomic(paths.report, report(state, ended));
        remember(state, ended, home);
      }
      new RunIndex(home).remove(runId);
    }
    return end;
  } finally {
    log.close();
    release();
  }
}
