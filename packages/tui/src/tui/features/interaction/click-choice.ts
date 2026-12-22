import { SelectList } from '../../engine/public.js';
import type { Component } from '../../rendering/component.js';
import { stripAnsi } from '../../rendering/text.js';

interface ClickablePanel {
  /** Digits answer the numbered rows of this panel. */
  readonly clickableNumbers?: boolean;
  /** False while a freshly shown prompt still ignores input. */
  acceptsPointer?(): boolean;
  handleInput?(data: string): void;
}

/** A choice row without the frame around it and the focus marker in front of it. */
export function rowText(line: string | undefined): string {
  return stripAnsi(line ?? '')
    .replace(/^[\s│┃›→]+/u, '')
    .replace(/[\s│┃]+$/u, '');
}

/**
 * Answers a panel from a click on one of its rows, the way its keys would.
 * `lines` is what the panel last drew, `row` the clicked line in it.
 */
export function clickChoice(panel: Component, lines: readonly string[], row: number): boolean {
  const target = rowText(lines[row]);
  // Quoted content (a command, a diff) sits above the choices, so only the lowest match counts.
  if (!target || lines.slice(row + 1).some((line) => rowText(line) === target)) return false;

  const clickable = panel as Component & ClickablePanel;
  const ready = () => clickable.acceptsPointer?.() !== false;
  // Every picker keeps its list in a field; find it instead of teaching each picker the mouse.
  for (const value of Object.values(panel)) {
    if (!(value instanceof SelectList) || !value.hasRow(target, rowText)) continue;
    if (ready()) value.activateRow(target, rowText);
    return true;
  }
  const digit = clickable.clickableNumbers ? /^([1-9])\s/u.exec(target)?.[1] : undefined;
  if (!digit) return false;
  if (ready()) clickable.handleInput?.(digit);
  return true;
}
