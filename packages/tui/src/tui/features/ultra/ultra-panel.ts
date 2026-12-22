/** The board of a run inside the TUI. It shows what `alran ultra watch` shows, and asks the run's questions. */

import { drawBoard, type Board, type Question } from '@alran/ultra/policy';
import { matchesKey } from '../../engine/public.js';
import type { Component } from '../../rendering/component.js';
import { truncateToWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { questionnaireFrameContentWidth, renderQuestionnaireFrame } from '../interaction/decision-frame.js';

export interface UltraPanelOptions {
  /** `undefined` for the moment before the first line of the log. */
  readonly board: () => Board | undefined;
  readonly questions: () => readonly Question[];
  readonly onAnswer: (answers: Readonly<Record<string, string>>) => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onReport: () => void;
  readonly onClose: () => void;
  readonly requestRender: () => void;
}

export class UltraPanel implements Component {
  private readonly given = new Map<string, string>();
  private text = '';
  private sent = false;

  constructor(private readonly options: UltraPanelOptions) {}

  invalidate(): void {}

  private open(): Question | undefined {
    return this.sent ? undefined : this.options.questions().find(({ id }) => !this.given.has(id));
  }

  handleInput(data: string): void {
    const { options } = this;
    if (matchesKey(data, 'escape')) return options.onClose();
    const question = this.open();
    if (question) this.type(data, question);
    else if (data === 'p') options.onPause();
    else if (data === 'r') options.onResume();
    else if (data === 'o') options.onReport();
    else if (data === 'q') return options.onClose();
    options.requestRender();
  }

  private type(data: string, { id }: Question): void {
    if (matchesKey(data, 'enter')) {
      this.given.set(id, this.text.trim());
      this.text = '';
      if (this.open()) return;
      this.sent = true;
      // An empty answer means: take what Ultra suggests.
      this.options.onAnswer(Object.fromEntries([...this.given].filter(([, text]) => text !== '')));
    } else if (matchesKey(data, 'backspace')) {
      this.text = [...this.text].slice(0, -1).join('');
    } else {
      // Pasted text comes in one piece, with markers around it.
      // eslint-disable-next-line no-control-regex
      this.text += data.replaceAll(/\u001B\[20[01]~/gu, '').replaceAll(/\s+/gu, ' ').replaceAll(/\u001B.*|[\u0000-\u001F\u007F]/gu, '');
    }
  }

  render(width: number): string[] {
    const safe = Math.max(0, Math.floor(width));
    if (safe === 0) return [];
    const inner = Math.max(20, questionnaireFrameContentWidth(safe));
    const muted = (text: string): string => chalk.hex(colors.muted)(text);
    const board = this.options.board();
    const question = this.open();
    const body = board ? [...drawBoard(board, inner)] : [muted('The run is starting.')];
    if (question) {
      const left = this.options.questions().length - this.given.size;
      body.push('', ...wrapTextWithAnsi(question.question, inner), ...(question.options.length > 0 ? wrapTextWithAnsi(muted(question.options.join(' / ')), inner) : []),
        ...wrapTextWithAnsi(`> ${this.text}`, inner), muted(truncateToWidth(`Enter alone takes: ${question.preset}`, inner)));
      return renderQuestionnaireFrame({ title: 'Ultra', meta: `${String(left)} to answer`, body, footer: 'enter answer · esc later' }, safe, 'signal');
    }
    const over = board !== undefined && ['succeeded', 'partial', 'blocked', 'stopped'].includes(board.status);
    const keys = [...(over || board?.status === 'paused' ? [] : ['p pause']), ...(board && ['paused', 'left', 'partial', 'blocked', 'stopped'].includes(board.status) ? ['r resume'] : []), 'o report', 'esc close'];
    return renderQuestionnaireFrame({ title: 'Ultra', ...(board ? { meta: board.runId } : {}), body, footer: keys.join(' · ') }, safe, 'signal');
  }
}
