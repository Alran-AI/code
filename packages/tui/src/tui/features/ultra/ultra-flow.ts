/** `/ultra`: the same runs and the same functions as `alran ultra`, inside the TUI. */

import * as policy from '@alran/ultra/policy';
import * as runs from '../../../cli/ultra-runs.js';
import type { Component } from '../../rendering/component.js';
import { UltraPanel } from './ultra-panel.js';

export interface UltraFlowOptions {
  readonly workspaceDir: string;
  readonly appendNotice: (content: string, kind?: 'warning' | 'error') => void;
  readonly showPanel: (panel: Component) => void;
  readonly closePanel: (panel?: Component) => boolean;
  readonly requestRender: () => void;
  /** For tests. */
  readonly runs?: typeof runs;
}

const REFRESH_MS = 1_000;

const HELP = `Ultra does work that is too big for one agent.
/ultra <goal>          start; at most $5, more with: alran ultra "<goal>" --budget 20
/ultra                 the board of the run
/ultra plan <goal>     only find out what has to be true and how it would be built
/ultra ask <question>  /ultra steer <what else you want>
/ultra pause | resume | stop | report [run]`;

export class UltraFlow {
  private panel: Component | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly leaving = new AbortController();
  private readonly runs: typeof runs;

  constructor(private readonly options: UltraFlowOptions) {
    this.runs = options.runs ?? runs;
  }

  async show(args: string): Promise<void> {
    try {
      await this.handle(args.trim());
    } catch (error) {
      this.options.appendNotice(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  stop(): void {
    this.leaving.abort();
    this.close();
  }

  private async handle(args: string): Promise<void> {
    const { workspaceDir: cwd, appendNotice } = this.options;
    const [, word = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/u.exec(args) ?? [];
    const unquoted = rest.replace(/^(["'])([\s\S]*)\1$/u, '$2').trim();
    const text = (): string => {
      if (unquoted === '') throw new Error(`Say what, for example: /ultra ${word} ${word === 'ask' ? 'Why does this take so long?' : 'The export also needs the tax number'}`);
      return unquoted;
    };
    if (word === 'help') return appendNotice(HELP);
    if (word === 'ask') {
      const [question, run] = [text(), this.runs.findRun(cwd)];
      appendNotice('One moment: a model reads the log of the run.');
      return appendNotice(await this.runs.askRun(run, question, this.leaving.signal));
    }
    if (word === 'steer') {
      await this.runs.tellRun(this.runs.findRun(cwd), { kind: 'steer', body: text() });
      return appendNotice('Understood. The run takes it in.');
    }
    if (word === 'plan') return this.start(text(), true);
    // "Stop the server when ..." is a goal and not a command.
    if (word !== '' && (!['status', 'watch', 'board', 'pause', 'resume', 'stop', 'report'].includes(word) || /\s/u.test(rest))) {
      return this.start(args.replace(/^(["'])([\s\S]*)\1$/u, '$2').trim(), false);
    }
    if (word === '' && this.runs.runsOf(cwd).length === 0) return appendNotice(HELP);
    const run = this.runs.findRun(cwd, rest || undefined);
    switch (word) {
      case 'pause': return this.pause(run);
      case 'resume': return this.resume(run);
      case 'report': return this.report(run);
      case 'stop':
        if (this.runs.readRun(run)?.engine.finished) throw new Error(`Run ${run.runId} is over already.`);
        await this.runs.tellRun(run, { kind: 'stop' });
        return appendNotice('It is stopping. What is proven is handed over as a branch.');
      default: return this.board(run);
    }
  }

  private async start(goal: string, planOnly: boolean): Promise<void> {
    const run = await this.runs.startRun(this.options.workspaceDir, { goal, planOnly, ask: true });
    this.options.appendNotice(`Ultra run ${run.runId} works in the background, for at most $5. You can close the TUI; it goes on.`);
    const note = this.runs.priceNote({});
    if (note) this.options.appendNotice(note);
    this.board(run);
  }

  private async pause(run: runs.Run): Promise<void> {
    if (this.runs.readRun(run)?.engine.finished) throw new Error(`Run ${run.runId} is over already.`);
    await this.runs.tellRun(run, { kind: 'pause' });
    this.options.appendNotice('Paused. Go on with: /ultra resume');
  }

  private async resume(run: runs.Run): Promise<void> {
    if (this.runs.readRun(run)?.engine.finished?.status === 'succeeded') throw new Error('The run has succeeded. To add something: /ultra steer <what else you want>');
    await this.runs.resumeRun(run);
    this.options.appendNotice('The run goes on.');
  }

  private report(run: runs.Run): void {
    const view = this.runs.readRun(run);
    if (view) this.options.appendNotice(policy.report(view.state, view.engine));
  }

  private board(run: runs.Run): void {
    this.close();
    const guarded = (work: () => Promise<void> | void) => (): void => {
      void (async () => work())().catch((error: unknown) => this.options.appendNotice(error instanceof Error ? error.message : String(error), 'error'));
    };
    let last = '';
    const panel = new UltraPanel({
      board: () => this.runs.readRun(run)?.board,
      questions: () => {
        const contract = this.runs.readRun(run)?.state.contract;
        return contract?.at === 'ready' ? contract.contract.questions : [];
      },
      onAnswer: (body) => guarded(() => this.runs.tellRun(run, { kind: 'answer', body }))(),
      onPause: guarded(() => this.pause(run)),
      onResume: guarded(() => this.resume(run)),
      onReport: guarded(() => this.report(run)),
      onClose: () => this.close(),
      requestRender: this.options.requestRender,
    });
    this.panel = panel;
    this.options.showPanel(panel);
    const keep = this.runs.keeper(run);
    let broken = false;
    const keepGoing = guarded(async () => {
      if (broken) return;
      broken = true;
      await keep();
      broken = false;
    });
    this.timer = setInterval(() => {
      keepGoing();
      const now = JSON.stringify([this.runs.readRun(run)?.board, this.runs.readRun(run)?.state.contract.at]);
      if (now === last) return;
      last = now;
      this.options.requestRender();
    }, REFRESH_MS);
    this.timer.unref();
  }

  private close(): void {
    clearInterval(this.timer);
    const { panel } = this;
    this.panel = undefined;
    if (panel) this.options.closePanel(panel);
  }
}
