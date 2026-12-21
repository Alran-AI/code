import type { ChalkInstance } from 'chalk';
import { renderLiveAgentLine, type LiveAgentRowModel } from '../agent-team/live-agent-area.js';
import type { Component } from '../rendering/component.js';
import { truncateToWidth } from '../rendering/text.js';
import { tuiChalk, tuiColors as colors } from '../theme/runtime.js';

export type TuiActivityPhase =
  | 'idle'
  | 'loading'
  | 'running'
  | 'retrying'
  | 'reconnecting'
  | 'compacting'
  | 'stopping'
  | 'error';

/** Controls that act on the run the activity line is reporting, not on the composer draft. */
export type TuiActivityControl = 'guide' | 'details' | 'interrupt';

export interface TuiActivityLineState {
  phase: TuiActivityPhase;
  runId?: string;
  startedAtMs?: number;
  loadingTarget?: 'session';
  message?: string;
  outputTokensPerSecond?: number;
  outputTokensPerSecondEstimated?: boolean;
  /**
   * A failed turn whose error text is already rendered in the transcript, so the
   * status line must report the failure without repeating the message. It lets
   * automation distinguish a settled failure from an ordinary idle: the marker
   * still leads with `error`, followed by `failed`.
   */
  errorSettled?: boolean;
  /**
   * The model is producing reasoning right now. Thinking is never surfaced in
   * the transcript; while it lasts this line reports "Thinking" instead of the
   * plain phase label.
   */
  thinking?: boolean;
  controls?: readonly TuiActivityControl[];
  /**
   * What Enter does with the composer draft while this run is in flight. The
   * footer (status line run hints) carries these keys, so the header row is
   * suppressed while the run is visible.
   */
  draftLabel?: string;
}

export interface TuiActivityLineOptions {
  animate?: boolean;
  now?: () => number;
  requestRender?: () => void;
  chalk?: ChalkInstance;
}

const ACTIVITY_TICK_INTERVAL_MS = 1_000;

/** Elapsed time is noise before the user's natural patience starts to drain. */
const ELAPSED_REVEAL_AFTER_MS = 1_500;

export class TuiActivityLine implements Component {
  private state: TuiActivityLineState = { phase: 'idle' };
  private readonly animate: boolean;
  private readonly now: () => number;
  private readonly requestRender: () => void;
  private readonly chalk: ChalkInstance;
  private activeStartedAtMs: number | undefined;
  private animationTimer: ReturnType<typeof setInterval> | undefined;
  private animationPaused = false;

  constructor(state: TuiActivityLineState, options: TuiActivityLineOptions = {}) {
    this.animate = options.animate ?? true;
    this.now = options.now ?? Date.now;
    this.requestRender = options.requestRender ?? (() => undefined);
    this.chalk = options.chalk ?? tuiChalk;
    this.setState(state);
  }

  setState(state: TuiActivityLineState): void {
    const wasActive = isTimedPhase(this.state.phase);
    const isActive = isTimedPhase(state.phase);
    const continuesRun = state.runId !== undefined && state.runId === this.state.runId;
    const activityChanged = activityKey(state) !== activityKey(this.state);
    const newRun =
      isActive && (!wasActive || (state.runId !== undefined && state.runId !== this.state.runId));

    this.state = state;
    if (state.startedAtMs !== undefined) {
      this.activeStartedAtMs = state.startedAtMs;
    } else if (newRun && !continuesRun) {
      this.activeStartedAtMs = this.now();
    } else if (!isActive && !continuesRun) {
      this.activeStartedAtMs = undefined;
    }

    if (isActive && this.animate && !this.animationPaused) this.startAnimation();
    else this.stopAnimation();
  }

  setAnimationPaused(paused: boolean): void {
    if (this.animationPaused === paused) return;
    this.animationPaused = paused;
    if (paused) {
      this.stopAnimation();
      return;
    }
    if (this.animate && isTimedPhase(this.state.phase)) this.startAnimation();
  }

  invalidate(): void {}

  render(width: number): string[] {
    const safeWidth = normalizeWidth(width);
    if (safeWidth === 0 || this.state.phase === 'idle') return [];
    // Avoid repeating a failure already shown in the transcript.
    if (this.state.phase === 'error' && this.state.errorSettled && !this.state.message?.trim()) {
      return [];
    }

    // The main agent's live row shares the live agent area's grammar: rail,
    // state word, action, elapsed. The footer (status line) carries the run
    // hints, so this row only reports what the agent is doing right now.
    return [
      truncateToWidth(
        renderLiveAgentLine(this.mainRow(), safeWidth, this.now()),
        safeWidth,
        this.chalk.hex(colors.dim)('…'),
      ),
    ];
  }

  private mainRow(): LiveAgentRowModel {
    const startedAtMs = this.activeStartedAtMs ?? this.now();
    const message = this.state.message?.trim();
    const rate =
      typeof this.state.outputTokensPerSecond === 'number' &&
      Number.isFinite(this.state.outputTokensPerSecond) &&
      this.state.outputTokensPerSecond > 0
        ? this.state.outputTokensPerSecond
        : undefined;
    let state: LiveAgentRowModel['state'] = 'running';
    let action: string | undefined;
    switch (this.state.phase) {
      case 'loading':
        state = 'loading';
        action = this.state.loadingTarget === 'session' ? 'session' : undefined;
        break;
      case 'running':
        state = this.state.thinking === true ? 'thinking' : 'running';
        action = message;
        break;
      case 'retrying':
        state = 'retrying';
        action = message || 'model request';
        break;
      case 'reconnecting':
        state = 'reconnecting';
        action = message;
        break;
      case 'compacting':
        state = 'compacting';
        action = 'context';
        break;
      case 'stopping':
        state = 'stopping';
        break;
      case 'error':
        state = 'failed';
        action = message;
        break;
      default:
        break;
    }
    return {
      // No name: the row sits where the activity line always was, so it is
      // unambiguously the main agent's row.
      name: '',
      state,
      ...(action ? { action } : {}),
      startedAtMs,
      updatedAtMs: this.now(),
      ...(rate !== undefined
        ? {
            tokenRatePerSecond: rate,
            tokenRateEstimated: this.state.outputTokensPerSecondEstimated === true,
          }
        : {}),
      // A settled failure reports the fact, not a duration: never reveal the clock.
      elapsedRevealDelayMs: this.state.phase === 'error' ? Number.POSITIVE_INFINITY : ELAPSED_REVEAL_AFTER_MS,
    };
  }

  dispose(): void {
    this.stopAnimation();
  }

  private startAnimation(): void {
    if (this.animationTimer) return;
    // The row has no spinner: the second clock is what keeps it alive, so the
    // ticker just re-renders once the displayed second can have changed.
    this.animationTimer = setInterval(() => {
      this.requestRender();
    }, ACTIVITY_TICK_INTERVAL_MS);
    this.animationTimer.unref();
  }

  private stopAnimation(): void {
    if (!this.animationTimer) return;
    clearInterval(this.animationTimer);
    this.animationTimer = undefined;
  }
}

export function resolveTuiActivityColor(state: TuiActivityLineState): string {
  if (state.phase === 'error' || state.phase === 'stopping') return colors.error;
  return state.phase === 'running' || state.phase === 'retrying' || state.phase === 'compacting'
    ? colors.orbit
    : colors.signal;
}

function isTimedPhase(phase: TuiActivityPhase): boolean {
  return phase !== 'idle' && phase !== 'error';
}

function activityKey(state: TuiActivityLineState): string {
  return `${state.phase}\u001F${state.loadingTarget ?? ''}\u001F${state.message ?? ''}\u001F${
    state.thinking === true ? 'thinking' : ''
  }`;
}

function normalizeWidth(width: number): number {
  return Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
}
