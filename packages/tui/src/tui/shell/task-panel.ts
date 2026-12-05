import type { TuiBackgroundTask } from '../../runtime/port.js';
import {
  renderLiveAgentArea,
  type LiveAgentRowModel,
} from '../agent-team/live-agent-area.js';
import {
  tuiAgentTeamMemberLabel,
  type TuiAgentTeamMember,
  type TuiAgentTeamSnapshot,
} from '../agent-team/model.js';
import type { Component } from '../rendering/component.js';
import type { TuiTodoItem } from '../todo/model.js';
import type { TuiKeybindingRegistry } from './keybindings.js';
import { TuiTodoPanel } from './todo-panel.js';

interface TaskSection {
  readonly kind: 'todo' | 'work';
  readonly lines: readonly string[];
}

/** Composer-adjacent projection for mutable work that must never rewrite Transcript history. */
export class TuiTaskPanel implements Component {
  private readonly todo: TuiTodoPanel;
  private agentTeam: TuiAgentTeamSnapshot | undefined;
  private backgroundTasks: readonly TuiBackgroundTask[] = [];

  constructor(keybindings?: TuiKeybindingRegistry) {
    this.todo = new TuiTodoPanel(keybindings);
  }

  setItems(items: readonly TuiTodoItem[]): void {
    this.todo.setItems(items);
  }

  setAgentTeam(snapshot: TuiAgentTeamSnapshot): void {
    this.agentTeam = snapshot;
  }

  setBackgroundTasks(tasks: readonly TuiBackgroundTask[]): void {
    this.backgroundTasks = tasks.map((task) => ({ ...task }));
  }

  toggleExpanded(): 'compact' | 'expanded' {
    return this.todo.toggleExpanded();
  }

  invalidate(): void {
    this.todo.invalidate();
  }

  render(width: number): string[] {
    const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    if (safeWidth < 4) return [];
    return this.renderSections(safeWidth).flatMap((section) => section.lines);
  }

  renderViewport(width: number, height: number): string[] {
    const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
    const safeHeight = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0;
    if (safeWidth < 4 || safeHeight === 0) return [];
    const sections = this.renderSections(safeWidth).filter((section) => section.lines.length > 0);
    const totalRows = sections.reduce((total, section) => total + section.lines.length, 0);
    if (totalRows <= safeHeight) return sections.flatMap((section) => section.lines);
    const budgets = allocateSectionRows(
      sections.map((section) => section.lines.length),
      safeHeight,
    );
    return sections.flatMap((section, index) =>
      fitTaskSection(section, budgets[index] ?? 0, this.todo.isExpanded()),
    );
  }

  private renderSections(width: number): readonly TaskSection[] {
    return [
      { kind: 'todo', lines: this.todo.render(width) },
      { kind: 'work', lines: this.renderWorkSummary(width) },
    ];
  }

  private renderWorkSummary(width: number): string[] {
    const team = this.agentTeam;
    const rows: LiveAgentRowModel[] = [];
    if (team) {
      for (const member of team.members) {
        if (!isLiveTeamMember(member)) continue;
        rows.push(teamMemberRow(member, team));
      }
    }
    for (const task of this.backgroundTasks) {
      if (!isTaskVisibleInSummary(task)) continue;
      rows.push(backgroundTaskRow(task));
    }
    if (rows.length === 0) return [];
    return renderLiveAgentArea(rows, width);
  }
}

/** Active or failed members are live rows; settled, delivered work is not. */
function isLiveTeamMember(member: TuiAgentTeamMember): boolean {
  return (
    member.status === 'queued' ||
    member.status === 'running' ||
    member.status === 'waiting' ||
    member.status === 'failed'
  );
}

function teamMemberRow(
  member: TuiAgentTeamMember,
  snapshot: TuiAgentTeamSnapshot,
): LiveAgentRowModel {
  const state =
    member.status === 'waiting'
      ? 'approval'
      : member.status === 'failed'
        ? 'failed'
        : member.status === 'queued'
          ? 'queued'
          : 'running';
  return {
    name: tuiAgentTeamMemberLabel(member, snapshot),
    state,
    ...(member.activity ? { action: member.activity } : {}),
    startedAtMs: member.startedAtMs,
    updatedAtMs: member.updatedAtMs,
  };
}

function backgroundTaskRow(task: TuiBackgroundTask): LiveAgentRowModel {
  const state =
    task.status === 'queued'
      ? 'queued'
      : task.status === 'running' || task.status === 'stopping'
        ? 'running'
        : task.status === 'failed' || task.status === 'lost'
          ? 'failed'
          : task.status === 'succeeded'
            ? 'done'
            : 'stopped';
  return {
    name: task.description?.trim() || 'Background task',
    state,
    ...(task.kind === 'bash' && task.command?.trim() ? { action: task.command } : {}),
    startedAtMs: task.startedAtMs ?? task.createdAtMs,
    updatedAtMs: task.updatedAtMs,
    ...(task.endedAtMs !== undefined ? { finishedAtMs: task.endedAtMs } : {}),
  };
}

function allocateSectionRows(lengths: readonly number[], height: number): number[] {
  const budgets = lengths.map(() => 0);
  let remaining = height;
  for (const [index, length] of lengths.entries()) {
    if (remaining === 0) break;
    if (length === 0) continue;
    budgets[index] = 1;
    remaining -= 1;
  }
  while (remaining > 0) {
    let allocated = false;
    for (const [index, length] of lengths.entries()) {
      if (remaining === 0) break;
      if ((budgets[index] ?? 0) >= length) continue;
      budgets[index] = (budgets[index] ?? 0) + 1;
      remaining -= 1;
      allocated = true;
    }
    if (!allocated) break;
  }
  return budgets;
}

function fitTaskSection(
  section: TaskSection,
  height: number,
  todoExpanded: boolean,
): readonly string[] {
  if (height <= 0) return [];
  if (section.lines.length <= height) return section.lines;
  if (section.kind !== 'todo') return section.lines.slice(0, height);
  if (todoExpanded) return section.lines.slice(0, height);
  const summary = section.lines.at(-1);
  if (!summary) return [];
  if (height === 1) return [summary];
  return [...section.lines.slice(0, height - 1), summary];
}

function isActiveTask(status: TuiBackgroundTask['status']): boolean {
  return status === 'queued' || status === 'running' || status === 'stopping';
}

function isTaskVisibleInSummary(task: TuiBackgroundTask): boolean {
  return isActiveTask(task.status) || task.deliveredAtMs === undefined;
}
