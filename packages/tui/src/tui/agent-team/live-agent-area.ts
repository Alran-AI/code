import { formatTuiDuration } from '../rendering/duration.js';
import { formatTokensPerSecond } from '../rendering/output-rate.js';
import { sanitizeTerminalText } from '../rendering/terminal-text.js';
import { truncateToWidth, visibleWidth } from '../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../theme/runtime.js';

/**
 * A live agent area row: one agent (the main agent or a delegated sub-agent)
 * and what it is doing right now. The pure model keeps the renderer
 * reusable — the same component later backs the Ultra board.
 */
export type LiveAgentRowState =
  | 'approval'
  | 'failed'
  | 'rate-limited'
  | 'reconnecting'
  | 'retrying'
  | 'running'
  | 'waiting-model'
  | 'queued'
  | 'loading'
  | 'thinking'
  | 'compacting'
  | 'stopping'
  | 'done'
  | 'stopped';

export interface LiveAgentRowModel {
  /** Display name. Never cut: it is the one fact the row must keep. */
  readonly name: string;
  readonly state: LiveAgentRowState;
  /** Current action ("Reading src/app.ts"). The first thing to be cut. */
  readonly action?: string;
  readonly startedAtMs: number;
  /** Last visible progress; the basis for the stall warning. */
  readonly updatedAtMs: number;
  /** Present for done/failed/stopped rows; ends the elapsed-time clock. */
  readonly finishedAtMs?: number;
  /** Optional output rate, rendered muted and only on wide terminals. */
  readonly tokenRatePerSecond?: number;
  readonly tokenRateEstimated?: boolean;
  /**
   * Elapsed time is noise while the value is still tiny: hide it until the
   * delay has passed (the activity line keeps its 1.5 s reveal window).
   */
  readonly elapsedRevealDelayMs?: number;
}

export interface RenderLiveAgentAreaOptions {
  readonly nowMs?: number;
  /** Without progress for this long an active row gets an amber stall note. */
  readonly stallThresholdMs?: number;
  /** Maximum visible rows before they fold into "+N more". */
  readonly maxRows?: number;
}

const DEFAULT_STALL_THRESHOLD_MS = 180_000;
const DEFAULT_MAX_ROWS = 4;
/** The token rate is metadata, not information: only wide terminals earn it. */
const TOKEN_RATE_MIN_WIDTH = 120;

/** Attention first, then live work, then settled rows. */
const STATE_ORDER: Record<LiveAgentRowState, number> = {
  approval: 0,
  failed: 1,
  'rate-limited': 2,
  stopping: 2,
  running: 3,
  thinking: 3,
  retrying: 3,
  reconnecting: 3,
  compacting: 3,
  loading: 4,
  'waiting-model': 4,
  queued: 5,
  done: 6,
  stopped: 7,
};

const STATE_WORD: Record<LiveAgentRowState, string> = {
  approval: 'approval',
  failed: 'failed',
  'rate-limited': 'rate limited',
  reconnecting: 'reconnecting',
  retrying: 'retrying',
  running: 'running',
  'waiting-model': 'waiting for model',
  queued: 'queued',
  loading: 'loading',
  thinking: 'thinking',
  compacting: 'compacting',
  stopping: 'stopping',
  done: 'done',
  stopped: 'stopped',
};

const STATE_COLOR: Record<LiveAgentRowState, string> = {
  approval: colors.warning,
  failed: colors.error,
  'rate-limited': colors.warning,
  reconnecting: colors.signal,
  retrying: colors.orbit,
  running: colors.accent,
  'waiting-model': colors.muted,
  queued: colors.muted,
  loading: colors.signal,
  thinking: colors.orbit,
  compacting: colors.orbit,
  stopping: colors.error,
  done: colors.muted,
  stopped: colors.muted,
};

const RAIL = '▎ ';

/**
 * Render the live agent area above the composer. Returns no rows while
 * everything is idle, so the area disappears instead of reserving space.
 */
export function renderLiveAgentArea(
  rows: readonly LiveAgentRowModel[],
  width: number,
  options: RenderLiveAgentAreaOptions = {},
): string[] {
  const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  if (safeWidth < 16 || rows.length === 0) return [];
  const nowMs = options.nowMs ?? Date.now();
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const sorted = [...rows].sort(
    (left, right) =>
      STATE_ORDER[left.state] - STATE_ORDER[right.state] || left.startedAtMs - right.startedAtMs,
  );
  const visible = sorted.slice(0, maxRows);
  const lines = visible.map((row) => renderRow(row, safeWidth, nowMs, options));
  const hidden = sorted.length - visible.length;
  if (hidden > 0) {
    lines.push(truncateToWidth(chalk.hex(colors.muted)(`  +${String(hidden)} more`), safeWidth, ''));
  }
  return lines;
}

/**
 * Render a single live agent row into `width` columns. Exported so the
 * activity line can share the exact row grammar (rail, state, action,
 * elapsed) while owning its own trailing controls.
 */
export function renderLiveAgentLine(
  row: LiveAgentRowModel,
  width: number,
  nowMs: number,
  options: RenderLiveAgentAreaOptions = {},
): string {
  return renderRow(row, width, nowMs, options);
}

function renderRow(
  row: LiveAgentRowModel,
  width: number,
  nowMs: number,
  options: RenderLiveAgentAreaOptions,
): string {
  const stateWord = STATE_WORD[row.state];
  const elapsedMs =
    row.finishedAtMs !== undefined
      ? Math.max(0, row.finishedAtMs - row.startedAtMs)
      : Math.max(0, nowMs - row.startedAtMs);
  const revealDelay = row.elapsedRevealDelayMs ?? 0;
  const showElapsed = row.finishedAtMs !== undefined || elapsedMs >= revealDelay;
  const elapsed = formatTuiDuration(elapsedMs / 1_000);
  const stallSuffix = renderStallSuffix(row, nowMs, options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS);
  const rateSuffix =
    width >= TOKEN_RATE_MIN_WIDTH
      ? formatTokenRate(row.tokenRatePerSecond, row.tokenRateEstimated === true)
      : '';

  // A row must stay on one physical row: the renderer moves the cursor by
  // logical rows, so an embedded CR/LF (multiline error text, a bash command,
  // agent activity) would desync every later frame. Collapse free-form input
  // before measuring and rendering, as the rest of the shell does.
  const plainName = toSingleLine(row.name);
  const plainAction = toSingleLine(row.action ?? '');

  const railWidth = visibleWidth(RAIL);
  const stateWidth = visibleWidth(stateWord);
  const nameWidth = visibleWidth(plainName);
  const suffixWidth = visibleWidth(`${stallSuffix}${rateSuffix}`);
  const elapsedWidth = showElapsed ? visibleWidth(` · ${elapsed}`) : 0;
  // Fixed parts first; the action eats whatever is left and is the first cut.
  const actionBudget =
    width - railWidth - stateWidth - 1 - nameWidth - suffixWidth - elapsedWidth - 2;
  let action = plainAction;
  if (action.length > 0) {
    if (actionBudget < 8) action = '';
    else if (visibleWidth(action) > actionBudget) {
      action = truncateToWidth(action, actionBudget, '…');
    }
  }

  const state = chalk.hex(STATE_COLOR[row.state])(stateWord);
  const name = chalk.hex(colors.text)(plainName);
  const tail = showElapsed
    ? `${stallSuffix}${rateSuffix} ${chalk.hex(colors.muted)(`· ${elapsed}`)}`
    : `${stallSuffix}${rateSuffix}`.trimStart();
  const line = `${chalk.hex(colors.accent)(RAIL)}${state}${
    name ? ` ${name}` : ''
  }${
    action ? chalk.hex(colors.muted)(` · ${action}`) : ''
  }${chalk.hex(colors.dim)(tail)}`;
  return truncateToWidth(line, width, chalk.hex(colors.muted)('…'));
}

function renderStallSuffix(
  row: LiveAgentRowModel,
  nowMs: number,
  stallThresholdMs: number,
): string {
  if (row.state !== 'running' && row.state !== 'waiting-model' && row.state !== 'queued') {
    return '';
  }
  const quietForMs = nowMs - row.updatedAtMs;
  if (quietForMs < stallThresholdMs) return '';
  const minutes = Math.max(1, Math.floor(quietForMs / 60_000));
  return ` ${chalk.hex(colors.warning)('! no output for ')}${chalk.hex(colors.warning)(`${minutes}m`)}`;
}

function formatTokenRate(value: number | undefined, estimated: boolean): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  return ` ${chalk.hex(colors.muted)(`· ${estimated ? '~' : ''}${formatTokensPerSecond(value)} tok/s`)}`;
}

/**
 * Collapse free-form text into a single physical row. Strips terminal
 * sequences (command and error output can carry raw ANSI) and turns every
 * whitespace run — CR, LF, tabs included — into a single space.
 */
function toSingleLine(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
}
