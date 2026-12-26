/** The schedules inside the TUI: list, details, history, log, and the form that creates and edits one. */

import {
  daemonLine,
  formatDuration,
  formatTime,
  runLine,
  scheduleDetails,
  scheduleLine,
  stateOf,
  toInput,
  type Overview,
  type RunRecord,
  type ScheduleInput,
  type ScheduleView,
} from '@alran/schedule';

import { matchesKey } from '../../engine/public.js';
import type { Component } from '../../rendering/component.js';
import { truncateToWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { questionnaireFrameContentWidth, renderQuestionnaireFrame } from '../interaction/decision-frame.js';

export interface SchedulePanelOptions {
  readonly workspaceDir: string;
  readonly overview: () => Overview;
  readonly runs: (scheduleId: string) => readonly RunRecord[];
  readonly log: (runId: string) => string;
  readonly setEnabled: (id: string, enabled: boolean) => Promise<unknown>;
  readonly runNow: (id: string) => Promise<RunRecord>;
  readonly remove: (id: string, force: boolean) => void;
  readonly cancel: (runId: string) => Promise<unknown>;
  readonly save: (input: ScheduleInput, id?: string) => Promise<ScheduleView>;
  readonly onClose: () => void;
  readonly requestRender: () => void;
  /** Rows the panel may use. */
  readonly maxRows?: () => number;
}

type View =
  | { readonly kind: 'list' }
  | { readonly kind: 'detail'; readonly id: string }
  | { readonly kind: 'history'; readonly id: string }
  | { readonly kind: 'log'; readonly id: string; readonly runId: string }
  | { readonly kind: 'delete'; readonly id: string }
  | { readonly kind: 'form'; readonly id?: string };

interface Field {
  readonly key: string;
  readonly label: string;
  readonly choices?: readonly (readonly [string, string])[];
  readonly hint?: string;
}

type Values = Record<string, string>;

const WHEN_HINT: Record<string, string> = {
  every: '30m, 2h or 1d',
  cron: 'minute hour day month weekday, for example 0 3 * * 1-5',
  at: '2026-12-27 09:00, or +2h',
};

/** The rows of the form; which there are depends on what has been chosen. */
export function formFields(values: Values): Field[] {
  const ultra = values.kind === 'ultra';
  return [
    { key: 'kind', label: 'Run', choices: [['ultra', 'Ultra goal'], ['prompt', 'one prompt']] },
    { key: 'text', label: ultra ? 'Goal' : 'Prompt' },
    { key: 'when', label: 'When', choices: [['every', 'every'], ['cron', 'cron'], ['at', 'once at']] },
    { key: 'value', label: values.when === 'cron' ? 'Expression' : values.when === 'at' ? 'Time' : 'Interval', hint: WHEN_HINT[values.when ?? 'every']! },
    ...(ultra ? [{ key: 'budget', label: 'Budget $', hint: 'the most one run may cost' }] : []),
    { key: 'timeLimit', label: 'Time limit', hint: ultra ? 'optional, for example 2h' : 'required, for example 30m' },
    ...(ultra
      ? []
      : [{ key: 'permission', label: 'Permission', choices: [['smart', 'smart (asks a model, refuses the rest)'], ['full', 'full access']] as const }]),
    { key: 'missed', label: 'If missed', choices: [['', 'default'], ['skip', 'skip'], ['run-once', 'run once']] },
    { key: 'name', label: 'Name', hint: 'optional' },
    { key: 'cwd', label: 'Folder' },
  ];
}

const emptyForm = (cwd: string): Values => ({
  kind: 'ultra', text: '', when: 'every', value: '1d', budget: '5', timeLimit: '', permission: 'smart', missed: '', name: '', cwd,
});

function formOf(schedule: ScheduleView): Values {
  const input = toInput(schedule);
  const when = input.cron ? 'cron' : input.at ? 'at' : 'every';
  return {
    kind: schedule.kind,
    text: schedule.text,
    when,
    value: input.cron ?? input.at ?? input.every ?? '',
    budget: schedule.budgetUsd === undefined ? '' : String(schedule.budgetUsd),
    timeLimit: schedule.timeLimitMs === undefined ? '' : formatDuration(schedule.timeLimitMs),
    permission: schedule.permission,
    missed: schedule.missed,
    name: schedule.name,
    cwd: schedule.cwd,
  };
}

export function formInput(values: Values, editing: boolean): ScheduleInput {
  const ultra = values.kind === 'ultra';
  const clearable = (value: string | undefined): string | null | undefined => value?.trim() || (editing ? null : undefined);
  const input: Record<string, unknown> = {
    kind: values.kind,
    text: values.text,
    [values.when ?? 'every']: values.value,
    budgetUsd: ultra ? clearable(values.budget) : undefined,
    timeLimit: clearable(values.timeLimit),
    permission: ultra ? undefined : values.permission,
    missed: values.missed || undefined,
    name: values.name?.trim() || undefined,
    cwd: values.cwd,
  };
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

// Pasted text comes in one piece, with markers around it.
const typedText = (data: string): string =>
  data
    // eslint-disable-next-line no-control-regex
    .replaceAll(/\u001B\[20[01]~/gu, '')
    .replaceAll(/\s+/gu, ' ')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/\u001B.*|[\u0000-\u001F\u007F]/gu, '');

export class SchedulePanel implements Component {
  private view: View = { kind: 'list' };
  private data: Overview;
  private selected = 0;
  private row = 0;
  private scroll = 0;
  private values: Values;
  private message = '';
  private busy = false;

  constructor(private readonly options: SchedulePanelOptions, initial?: { form?: boolean; historyOf?: string }) {
    this.data = options.overview();
    this.values = emptyForm(options.workspaceDir);
    if (initial?.form) this.view = { kind: 'form' };
    if (initial?.historyOf) this.view = { kind: 'history', id: initial.historyOf };
  }

  invalidate(): void {}

  /** Reads anew; returns whether anything shown has changed. */
  refresh(): boolean {
    const before = JSON.stringify([this.data, this.listed()]);
    this.data = this.options.overview();
    return this.view.kind === 'log' || JSON.stringify([this.data, this.listed()]) !== before;
  }

  private current(id?: string): ScheduleView | undefined {
    const wanted = id ?? ('id' in this.view ? this.view.id : undefined);
    return wanted ? this.data.schedules.find((entry) => entry.id === wanted) : this.data.schedules[this.selected];
  }

  private listed(): readonly RunRecord[] {
    return this.view.kind === 'history' ? this.options.runs(this.view.id) : [];
  }

  private go(view: View): void {
    this.view = view;
    this.row = 0;
    this.scroll = 0;
    this.message = '';
  }

  private act(work: () => Promise<string> | string): void {
    if (this.busy) return;
    this.busy = true;
    void (async () => {
      try {
        this.message = await work();
      } catch (error) {
        this.message = error instanceof Error ? error.message : String(error);
      } finally {
        this.busy = false;
        this.data = this.options.overview();
        this.selected = Math.min(this.selected, Math.max(0, this.data.schedules.length - 1));
        this.options.requestRender();
      }
    })();
  }

  handleInput(data: string): void {
    if (this.view.kind === 'form') this.formKey(data);
    else this.browseKey(data);
    this.options.requestRender();
  }

  private browseKey(data: string): void {
    const { view } = this;
    const step = matchesKey(data, 'up') ? -1 : matchesKey(data, 'down') ? 1 : 0;
    if (matchesKey(data, 'escape') || data === 'q') {
      if (view.kind === 'list') return this.options.onClose();
      if (view.kind === 'log') return this.go({ kind: 'history', id: view.id });
      return this.go({ kind: 'list' });
    }
    if (view.kind === 'delete') {
      const schedule = this.current();
      if (data === 'y' && schedule) {
        this.go({ kind: 'list' });
        return this.act(() => {
          this.options.remove(schedule.id, true);
          return `Deleted "${schedule.name}".`;
        });
      }
      if (data === 'n') this.go({ kind: 'list' });
      return;
    }
    if (view.kind === 'log') {
      this.scroll = Math.max(0, this.scroll - step);
      return;
    }
    if (view.kind === 'history') {
      const runs = this.listed();
      this.row = Math.max(0, Math.min(runs.length - 1, this.row + step));
      const run = runs[this.row];
      if (!run) return;
      if (matchesKey(data, 'enter')) return this.go({ kind: 'log', id: view.id, runId: run.id });
      if (data === 'c') {
        this.act(async () => {
          await this.options.cancel(run.id);
          return 'Asked to stop.';
        });
      }
      return;
    }
    if (data === 'n') {
      this.values = emptyForm(this.options.workspaceDir);
      return this.go({ kind: 'form' });
    }
    if (view.kind === 'list') {
      this.selected = Math.max(0, Math.min(this.data.schedules.length - 1, this.selected + step));
    } else {
      this.scroll = Math.max(0, this.scroll + step);
    }
    const schedule = this.current();
    if (!schedule) return;
    if (matchesKey(data, 'enter') && view.kind === 'list') this.go({ kind: 'detail', id: schedule.id });
    else if (data === 'h') this.go({ kind: 'history', id: schedule.id });
    else if (data === 'd') this.go({ kind: 'delete', id: schedule.id });
    else if (data === 'e') {
      this.values = formOf(schedule);
      this.go({ kind: 'form', id: schedule.id });
    } else if (data === 'r') {
      this.act(async () => {
        const run = await this.options.runNow(schedule.id);
        return run.status === 'queued' ? 'Waits for a free slot.' : run.status === 'failed' ? (run.error ?? 'It did not start.') : 'Started in the background.';
      });
    } else if (data === 'p') {
      const enable = !schedule.enabled;
      this.act(async () => {
        await this.options.setEnabled(schedule.id, enable);
        return enable ? `Enabled "${schedule.name}".` : `Paused "${schedule.name}".`;
      });
    }
  }

  private formKey(data: string): void {
    const view = this.view as Extract<View, { kind: 'form' }>;
    if (matchesKey(data, 'escape')) return this.go(view.id ? { kind: 'detail', id: view.id } : { kind: 'list' });
    const fields = formFields(this.values);
    const save = fields.length;
    if (matchesKey(data, 'up')) this.row = Math.max(0, this.row - 1);
    else if (matchesKey(data, 'down') || matchesKey(data, 'tab')) this.row = Math.min(save, this.row + 1);
    else if (matchesKey(data, 'ctrl+s') || (matchesKey(data, 'enter') && this.row === save)) this.submit(view.id);
    else if (matchesKey(data, 'enter')) this.row += 1;
    else {
      const field = fields[this.row];
      if (!field) return;
      const value = this.values[field.key] ?? '';
      if (field.choices) {
        const step = matchesKey(data, 'left') ? -1 : matchesKey(data, 'right') || data === ' ' ? 1 : 0;
        if (!step) return;
        const at = field.choices.findIndex(([choice]) => choice === value);
        this.values = { ...this.values, [field.key]: field.choices[(at + step + field.choices.length) % field.choices.length]![0] };
      } else if (matchesKey(data, 'backspace')) {
        this.values = { ...this.values, [field.key]: [...value].slice(0, -1).join('') };
      } else if (matchesKey(data, 'ctrl+u')) {
        this.values = { ...this.values, [field.key]: '' };
      } else {
        this.values = { ...this.values, [field.key]: value + typedText(data) };
      }
    }
  }

  private submit(id: string | undefined): void {
    this.act(async () => {
      const saved = await this.options.save(formInput(this.values, id !== undefined), id);
      this.go({ kind: 'list' });
      this.data = this.options.overview();
      this.selected = Math.max(0, this.data.schedules.findIndex((entry) => entry.id === saved.id));
      return `${id ? 'Saved' : 'Created'} "${saved.name}".`;
    });
  }

  render(width: number): string[] {
    const safe = Math.max(0, Math.floor(width));
    if (safe === 0) return [];
    const inner = Math.max(20, questionnaireFrameContentWidth(safe));
    const muted = (text: string): string => chalk.hex(colors.muted)(text);
    const line = (text: string): string => truncateToWidth(text, inner);
    const picked = (on: boolean, text: string): string => line(on ? chalk.bold(`› ${text}`) : `  ${text}`);
    const rows = Math.max(5, (this.options.maxRows?.() ?? 24) - 6);
    /** A window of `rows` lines that keeps the line at `focus` visible. */
    const around = (lines: readonly string[], focus: number): string[] => {
      const start = Math.max(0, Math.min(focus - Math.floor(rows / 2), lines.length - rows));
      return lines.slice(start, start + rows);
    };
    const { view } = this;
    const schedule = this.current();
    let title = 'Schedules';
    let body: string[];
    let footer: string;

    if (view.kind === 'form') {
      title = view.id ? 'Edit schedule' : 'New schedule';
      const fields = formFields(this.values);
      const lines = fields.map((field, index) => {
        const value = this.values[field.key] ?? '';
        const shown = field.choices
          ? `‹ ${field.choices.find(([choice]) => choice === value)?.[1] ?? value} ›`
          : `${value}${index === this.row ? '▏' : ''}`;
        const hint = !field.choices && !value && field.hint ? muted(field.hint) : '';
        // The end of a long text is where the typing happens.
        const room = inner - 15;
        const tail = !field.choices && index === this.row && [...shown].length > room ? `…${[...shown].slice(-(room - 1)).join('')}` : shown;
        return picked(index === this.row, `${field.label.padEnd(11)} ${tail}${hint ? ` ${hint}` : ''}`);
      });
      lines.push(picked(this.row === fields.length, view.id ? '[ Save ]' : '[ Create ]'));
      body = around(lines, this.row);
      const hint = fields[this.row]?.hint;
      if (hint) body.push(line(muted(hint)));
      footer = '↑↓ field · ←→ choose · enter next · ctrl+s save · esc cancel';
    } else if (view.kind === 'history') {
      const runs = this.listed();
      title = `History · ${schedule?.name ?? view.id}`;
      body = runs.length
        ? around(runs.map((run, index) => picked(index === this.row, runLine(run, schedule?.timezone))), this.row)
        : [muted('No runs yet.')];
      footer = 'enter log · c cancel run · esc back';
    } else if (view.kind === 'log') {
      title = `Log · ${view.runId}`;
      const all = this.options.log(view.runId).trimEnd().split('\n').flatMap((text) => wrapTextWithAnsi(text, inner));
      this.scroll = Math.min(this.scroll, Math.max(0, all.length - rows));
      const end = all.length - this.scroll;
      body = all.join('') ? all.slice(Math.max(0, end - rows), end) : [muted('Nothing has been written yet.')];
      footer = '↑↓ scroll · esc back';
    } else if (view.kind === 'delete') {
      title = 'Delete schedule';
      body = [
        line(`Delete "${schedule?.name ?? view.id}" and its history?`),
        ...(schedule?.activeRuns ? [line('A run is going. It will be stopped.')] : []),
      ];
      footer = 'y delete · n keep';
    } else if (view.kind === 'detail' && schedule) {
      title = `Schedule · ${schedule.name}`;
      const runs = this.options.runs(schedule.id).slice(0, 3);
      const all = [
        ...scheduleDetails(schedule).flatMap((text) => wrapTextWithAnsi(text, inner)),
        ...(runs.length ? ['', ...runs.map((run) => line(runLine(run, schedule.timezone)))] : []),
      ];
      this.scroll = Math.min(this.scroll, Math.max(0, all.length - rows));
      body = all.slice(this.scroll, this.scroll + rows);
      footer = `r run now · p ${schedule.enabled ? 'pause' : 'enable'} · e edit · h history · d delete · esc back`;
    } else {
      const list = this.data.schedules;
      body = list.length
        ? around(
            list.map((entry, index) => picked(index === this.selected, scheduleLine(entry).slice(entry.id.length + 2))),
            this.selected,
          )
        : [muted('No schedules yet. Press n to create one.')];
      const chosen = list[this.selected];
      if (chosen) {
        const last = chosen.lastRun;
        body.push(line(muted(`${chosen.id} · ${stateOf(chosen)}${last ? ` · last run ${last.status} ${formatTime(last.createdAt, chosen.timezone)}` : ''}`)));
      }
      body.push('', ...wrapTextWithAnsi(muted(daemonLine(this.data.daemon)), inner));
      footer = 'enter details · n new · r run · p pause/enable · e edit · h history · d delete · esc close';
    }
    if (this.message) body.push('', ...wrapTextWithAnsi(this.message, inner));
    return renderQuestionnaireFrame({ title, body, footer }, safe, 'signal');
  }
}
