import { parseRateLimitIntervalMs } from '@alran/config';
import { getKeybindings, matchesKey } from '../../engine/public.js';
import type { Component } from '../../rendering/component.js';
import { truncateToWidth, visibleWidth } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { panelLayout } from '../../widgets/panel-frame.js';

/** Provider retry behaviors, in picker order. `default` follows the general `retry:` block. */
export const TUI_RATE_LIMIT_MODES = ['default', 'none', 'once', 'infinite'] as const;
export type TuiRateLimitMode = (typeof TUI_RATE_LIMIT_MODES)[number];

export interface ParsedRateLimitCommand {
  readonly mode: TuiRateLimitMode;
  readonly retryIntervalMs?: number;
}

export type RateLimitCommandParseResult =
  | { readonly kind: 'picker' }
  | { readonly kind: 'settings'; readonly settings: ParsedRateLimitCommand }
  | { readonly kind: 'error'; readonly message: string };

export function parseRateLimitCommand(args: string): RateLimitCommandParseResult {
  const tokens = args.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return { kind: 'picker' };
  if (tokens.length > 2) {
    return { kind: 'error', message: 'Usage: /ratelimit [default|none|once|infinite] [interval, e.g. 500ms].' };
  }

  const first = tokens[0]!;
  const explicitMode = (TUI_RATE_LIMIT_MODES as readonly string[]).includes(first);
  if (!explicitMode && tokens.length > 1) {
    return { kind: 'error', message: 'Usage: /ratelimit 500ms or /ratelimit infinite 500ms.' };
  }
  const mode = explicitMode ? (first as TuiRateLimitMode) : 'infinite';
  const intervalToken = explicitMode ? tokens[1] : first;
  if (!intervalToken) return { kind: 'settings', settings: { mode } };
  if (mode !== 'infinite') {
    return { kind: 'error', message: 'A custom retry interval requires the infinite mode. Use /ratelimit infinite 500ms.' };
  }

  const intervalMs = parseRateLimitIntervalMs(intervalToken);
  if (intervalMs === undefined) {
    return { kind: 'error', message: 'Retry interval must be between 100ms and 1h (e.g. 500ms, 1s, or 2m).' };
  }
  return { kind: 'settings', settings: { mode, retryIntervalMs: intervalMs } };
}

export const TUI_RATE_LIMIT_MODE_LABELS: Record<TuiRateLimitMode, string> = {
  default: 'Default',
  none: "Don't retry",
  once: 'Retry once',
  infinite: 'Keep retrying',
};

const RATE_LIMIT_MODE_DESCRIPTIONS: Record<TuiRateLimitMode, string> = {
  default: 'The general retry: block in config.yaml decides.',
  none: 'Fail the request at once after provider throttling (429) or a server error (5xx).',
  once: 'Retry once after a 429 or 5xx response, then fail.',
  infinite: 'Keep retrying after 429 or 5xx responses; waits come from the rateLimit: block.',
};

export interface TuiRateLimitPickerOptions {
  /** The mode saved in config.yaml; undefined when the Runtime has none. */
  readonly read: () => Promise<string | undefined>;
  readonly save: (mode: TuiRateLimitMode) => Promise<void> | void;
  readonly onClose: () => void;
  readonly requestRender: () => void;
}

/**
 * Chooses what Alran Code does after provider throttling (429) or server errors (5xx).
 * `Enter` persists the focused behavior in config.yaml; `Esc` keeps the current one.
 */
export class TuiRateLimitPicker implements Component {
  private selectedIndex: number;
  private current: string | undefined;
  private busy = false;
  private error = false;
  private disposed = false;

  constructor(private readonly options: TuiRateLimitPickerOptions) {
    this.selectedIndex = 0;
    void this.load();
  }

  handleInput(data: string): void {
    if (this.busy || this.disposed) return;
    const keys = getKeybindings();
    if (keys.matches(data, 'tui.select.cancel') || matchesKey(data, 'ctrl+c')) {
      this.options.onClose();
      return;
    }
    if (keys.matches(data, 'tui.select.confirm')) {
      void this.commit();
      return;
    }
    if (keys.matches(data, 'tui.select.up')) {
      this.selectedIndex =
        (this.selectedIndex - 1 + TUI_RATE_LIMIT_MODES.length) % TUI_RATE_LIMIT_MODES.length;
    } else if (keys.matches(data, 'tui.select.down')) {
      this.selectedIndex = (this.selectedIndex + 1) % TUI_RATE_LIMIT_MODES.length;
    } else {
      return;
    }
    this.options.requestRender();
  }

  dispose(): void {
    this.disposed = true;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.renderViewport(width, 16);
  }

  renderViewport(width: number, height: number): string[] {
    const rows = Math.max(0, Math.floor(height));
    if (width <= 0 || rows === 0) return [];
    const layout = panelLayout(width, rows, footerText(width, this.busy));
    const focused =
      TUI_RATE_LIMIT_MODES[Math.min(this.selectedIndex, TUI_RATE_LIMIT_MODES.length - 1)];
    if (!focused) return [];
    const nameWidth = Math.max(
      ...TUI_RATE_LIMIT_MODES.map((mode) => visibleWidth(TUI_RATE_LIMIT_MODE_LABELS[mode])),
    );
    const body = TUI_RATE_LIMIT_MODES.map((mode) =>
      renderRow(
        TUI_RATE_LIMIT_MODE_LABELS[mode],
        this.current !== undefined && mode === this.current,
        mode === focused,
        nameWidth,
      ),
    );
    body.push(
      truncateToWidth(
        `  ${chalk.hex(colors.muted)(RATE_LIMIT_MODE_DESCRIPTIONS[focused])}`,
        layout.contentWidth,
        '…',
      ),
    );
    if (this.error) body.push(chalk.hex(colors.error)("Couldn't save the rate-limit behavior."));
    return layout.render({
      title: 'Provider errors',
      meta: 'what happens after a 429 / 5xx',
      body,
    });
  }

  private async load(): Promise<void> {
    try {
      const mode = await this.options.read();
      if (this.disposed) return;
      this.current = mode;
      const index = (TUI_RATE_LIMIT_MODES as readonly string[]).indexOf(mode ?? '');
      if (index >= 0) this.selectedIndex = index;
      this.options.requestRender();
    } catch {
      if (!this.disposed) this.options.requestRender();
    }
  }

  private async commit(): Promise<void> {
    const mode = TUI_RATE_LIMIT_MODES[this.selectedIndex];
    if (!mode) return;
    if (mode === this.current) {
      this.options.onClose();
      return;
    }
    this.busy = true;
    this.error = false;
    this.options.requestRender();
    try {
      await this.options.save(mode);
      this.current = mode;
      if (!this.disposed) this.options.onClose();
    } catch {
      this.error = true;
      this.busy = false;
      if (!this.disposed) this.options.requestRender();
    }
  }
}

function renderRow(label: string, current: boolean, focused: boolean, nameWidth: number): string {
  const marker = focused ? '›' : ' ';
  const name = focused ? chalk.bold.hex(colors.signal)(label) : chalk.hex(colors.text)(label);
  // Pad both columns so the badges line up regardless of which row is current.
  const pad = ' '.repeat(Math.max(0, nameWidth - visibleWidth(label)));
  const badge = current ? chalk.hex(colors.success)(CURRENT_BADGE.trim()) : '';
  const badgePad = ' '.repeat(Math.max(0, visibleWidth(CURRENT_BADGE) - visibleWidth(badge)));
  return `${marker} ${name}${pad} ${badge}${badgePad}`;
}

const CURRENT_BADGE = ' current ';

function footerText(width: number, busy: boolean): string {
  if (busy) return 'Saving…';
  return width >= 56 ? '↑↓ behavior · Enter save · Esc cancel' : '↑↓ · Enter · Esc';
}
