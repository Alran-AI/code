/** `/schedule`: the same schedules as `alran schedule`, inside the TUI. */

import { runLine, scheduleLine, type ScheduleService } from '@alran/schedule';

import { scheduleService } from '../../../cli/schedule-host.js';
import type { Component } from '../../rendering/component.js';
import { SchedulePanel } from './schedule-panel.js';

export interface ScheduleFlowOptions {
  readonly workspaceDir: string;
  readonly dataDir?: string;
  readonly appendNotice: (content: string, kind?: 'warning' | 'error') => void;
  readonly showPanel: (panel: Component) => void;
  readonly closePanel: (panel?: Component) => boolean;
  readonly requestRender: () => void;
  readonly maxRows?: () => number;
  /** For tests. */
  readonly service?: ScheduleService;
}

const REFRESH_MS = 2_000;

const HELP = `Schedules start autonomous runs by themselves: an Ultra goal or one prompt, once, every so often, or by cron.
/schedule                  the list; n creates, r runs now, p pauses, e edits, h history, d deletes
/schedule new              the form for a new one
/schedule list             print them
/schedule history [name]   past runs
/schedule run|pause|enable|delete <name or id>
Everything else: alran schedule --help`;

export class ScheduleFlow {
  private panel: SchedulePanel | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private schedules: ScheduleService | undefined;

  constructor(private readonly options: ScheduleFlowOptions) {}

  private get service(): ScheduleService {
    this.schedules ??=
      this.options.service ?? scheduleService(this.options.dataDir ? { dataDir: this.options.dataDir } : {});
    return this.schedules;
  }

  async show(args: string): Promise<void> {
    try {
      await this.handle(args.trim());
    } catch (error) {
      this.options.appendNotice(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  stop(): void {
    this.close();
  }

  private async handle(args: string): Promise<void> {
    const { appendNotice } = this.options;
    const [, word = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/u.exec(args) ?? [];
    const ref = rest.replace(/^(["'])([\s\S]*)\1$/u, '$2').trim();
    const named = (): string => {
      if (!ref) throw new Error(`Say which schedule: /schedule ${word} <name or id>`);
      return ref;
    };
    switch (word) {
      case '':
        return this.open();
      case 'new':
      case 'add':
        return this.open({ form: true });
      case 'help':
        return appendNotice(HELP);
      case 'list': {
        const all = this.service.list();
        return appendNotice(all.length ? all.map(scheduleLine).join('\n') : 'No schedules yet. Create one with: /schedule new');
      }
      case 'history': {
        if (ref) return this.open({ historyOf: this.service.get(ref).id });
        const runs = this.service.runs(undefined, 20);
        return appendNotice(runs.length ? runs.map((run) => `${runLine(run)}  ${run.task.name}`).join('\n') : 'No runs yet.');
      }
      case 'run': {
        const run = await this.service.runNow(named());
        if (run.status === 'failed') throw new Error(run.error ?? 'It did not start.');
        return appendNotice(run.status === 'queued' ? `Run ${run.id} waits for a free slot.` : `Run ${run.id} works in the background. See it with: /schedule history ${run.scheduleId}`);
      }
      case 'pause':
        return appendNotice(`Paused "${(await this.service.setEnabled(named(), false)).name}".`);
      case 'enable':
      case 'resume':
        return appendNotice(`Enabled "${(await this.service.setEnabled(named(), true)).name}".`);
      case 'delete':
        return appendNotice(`Deleted "${this.service.remove(named()).name}".`);
      default:
        throw new Error(`/schedule does not know "${word}". See: /schedule help`);
    }
  }

  private open(initial?: { form?: boolean; historyOf?: string }): void {
    this.close();
    const service = (): ScheduleService => this.service;
    const panel = new SchedulePanel(
      {
        workspaceDir: this.options.workspaceDir,
        overview: () => service().overview(),
        runs: (id) => service().runs(id, 50),
        log: (runId) => service().log(runId, 32 * 1024),
        setEnabled: (id, enabled) => service().setEnabled(id, enabled),
        runNow: (id) => service().runNow(id),
        remove: (id, force) => void service().remove(id, { force }),
        cancel: (runId) => service().cancel(runId),
        save: (input, id) => (id ? service().update(id, input) : service().create(input)),
        onClose: () => this.close(),
        requestRender: this.options.requestRender,
        ...(this.options.maxRows ? { maxRows: this.options.maxRows } : {}),
      },
      initial,
    );
    this.panel = panel;
    this.options.showPanel(panel);
    this.timer = setInterval(() => {
      try {
        if (panel.refresh()) this.options.requestRender();
      } catch (error) {
        this.close();
        this.options.appendNotice(error instanceof Error ? error.message : String(error), 'error');
      }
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
