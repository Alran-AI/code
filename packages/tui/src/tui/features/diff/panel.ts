import { panelLayout } from '../../widgets/panel-frame.js';
import { decodePrintableKey, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth } from '../../rendering/text.js';
import {
  renderTuiActionHint,
  tuiChalk as chalk,
  tuiColors as colors,
} from '../../theme/runtime.js';
import { renderTuiStructuredPreview } from '../../transcript/presentation/structured-preview.js';
import type { TranscriptCell } from '../../transcript/model.js';
import type { TranscriptProjectionSource } from '../../transcript/projection-window.js';
import type {
  TuiDiffPreviewBlock,
  TuiStructuredPreview,
  TuiStructuredPreviewState,
} from '../../../types/runtime-models.js';
import type { TuiFeatureScreen } from '../../shell/surface-host.js';
import {
  formatTuiKeybinding,
  getDefaultTuiKeybindingRegistry,
  type TuiKeybindingRegistry,
} from '../../shell/keybindings.js';

/** Upper bound of diff body lines rendered for a single expanded change. */
const MAX_DIFF_BODY_LINES = 10_000;

export interface TuiDiffOverviewPanelOptions {
  source: TranscriptProjectionSource;
  onCancel: () => void;
  requestRender: () => void;
  writeClipboardText?: (text: string) => Promise<void>;
  keybindings?: TuiKeybindingRegistry;
}

interface DiffOverviewEntry {
  readonly key: string;
  readonly path: string;
  added: number;
  removed: number;
  changes: number;
  state: TuiStructuredPreviewState;
  readonly previews: TuiStructuredPreview[];
  readonly rawDiffs: string[];
}

/**
 * Persistent, live overview of every file change in the current Session.
 *
 * The panel reads diff blocks straight from the durable transcript source and
 * re-derives its entries on every frame, so it tracks the Session without
 * mutating any original event. Expanding a file renders the actual diffs with
 * the shared structured-preview renderer (syntax highlighting + line colors).
 */
export class TuiDiffOverviewPanel implements TuiFeatureScreen, Component, Focusable {
  readonly id = 'diff';
  readonly layoutRoot: Component;
  readonly fullscreenViewport = true;
  readonly handlesViewportKeys = true;
  private _focused = false;
  private selectedIndex = 0;
  private selectedKey: string | undefined;
  private readonly expandedKeys = new Set<string>();
  private scrollTop = 0;
  private viewportRows = 9;
  private notice: string | undefined;
  private disposed = false;

  constructor(private readonly options: TuiDiffOverviewPanelOptions) {
    const root: Component = { render: (width) => this.render(width), invalidate: () => undefined };
    this.layoutRoot = root;
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
  }

  dispose(): void {
    this.disposed = true;
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.options.onCancel();
      return;
    }
    const printable = decodePrintableKey(data) ?? data;
    if (printable === 'q' || printable === 'Q') {
      this.options.onCancel();
      return;
    }
    const entries = this.buildEntries();
    if (entries.length === 0) return;

    if (matchesKey(data, 'up') || printable === 'k') {
      this.moveSelection(-1, entries);
      return;
    }
    if (matchesKey(data, 'down') || printable === 'j') {
      this.moveSelection(1, entries);
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.moveSelection(-this.pageStep(), entries);
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.moveSelection(this.pageStep(), entries);
      return;
    }
    if (matchesKey(data, 'enter') || printable === 'x' || printable === ' ') {
      this.toggleExpand(entries);
      return;
    }
    if (printable === 'c' || printable === 'C') {
      this.copySelected(entries);
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.renderViewport(width, 24);
  }

  renderViewport(width: number, height: number): string[] {
    const entries = this.buildEntries();
    this.reconcileSelection(entries);
    const footer = this.renderFooter(entries);
    const layout = panelLayout(width, height, footer);
    const content = this.renderContent(layout.contentWidth, entries);
    this.viewportRows = Math.max(1, layout.bodyHeight);
    this.keepSelectionVisible(content.length, layout.bodyHeight);
    const visible = content.slice(this.scrollTop, this.scrollTop + layout.bodyHeight);
    return panelLayout(width, height, footer).render({
      title: 'Diff Overview',
      meta: this.meta(entries),
      body: visible,
    });
  }

  private buildEntries(): DiffOverviewEntry[] {
    const entries: DiffOverviewEntry[] = [];
    const byKey = new Map<string, DiffOverviewEntry>();
    const source = this.options.source;
    for (let index = 0; index < source.length; index += 1) {
      const cell = source.cellAt(index);
      if (!cell || !cell.structuredPreview) continue;
      const preview = cell.structuredPreview;
      for (const block of preview.blocks) {
        if (block.kind !== 'diff') continue;
        const path = this.pathFor(cell, block);
        let entry = byKey.get(path);
        if (!entry) {
          entry = {
            key: path,
            path,
            added: 0,
            removed: 0,
            changes: 0,
            state: preview.state,
            previews: [],
            rawDiffs: [],
          };
          byKey.set(path, entry);
          entries.push(entry);
        }
        entry.added += block.addedLines;
        entry.removed += block.removedLines;
        entry.changes += 1;
        entry.state = preview.state;
        entry.previews.push({ schemaVersion: 1, state: preview.state, blocks: [block] });
        entry.rawDiffs.push(block.diff);
      }
    }
    return entries;
  }

  private pathFor(cell: TranscriptCell, block: TuiDiffPreviewBlock): string {
    const fromBlock = sanitizeTerminalText(block.path ?? '').trim();
    if (fromBlock) return fromBlock;
    const fromTitle = sanitizeTerminalText(cell.title ?? '').trim();
    if (fromTitle) return fromTitle;
    return 'file';
  }

  private reconcileSelection(entries: readonly DiffOverviewEntry[]): void {
    if (entries.length === 0) {
      this.selectedIndex = 0;
      this.selectedKey = undefined;
      return;
    }
    const keyIndex = this.selectedKey
      ? entries.findIndex((entry) => entry.key === this.selectedKey)
      : -1;
    this.selectedIndex = keyIndex >= 0 ? keyIndex : Math.min(this.selectedIndex, entries.length - 1);
    this.selectedKey = entries[this.selectedIndex].key;
  }

  private moveSelection(delta: number, entries: readonly DiffOverviewEntry[]): void {
    const next = Math.max(0, Math.min(entries.length - 1, this.selectedIndex + delta));
    if (next === this.selectedIndex) return;
    this.selectedIndex = next;
    this.selectedKey = entries[next].key;
    this.options.requestRender();
  }

  private toggleExpand(entries: readonly DiffOverviewEntry[]): void {
    const entry = entries[this.selectedIndex];
    if (!entry) return;
    if (this.expandedKeys.has(entry.key)) this.expandedKeys.delete(entry.key);
    else this.expandedKeys.add(entry.key);
    this.options.requestRender();
  }

  private copySelected(entries: readonly DiffOverviewEntry[]): void {
    const entry = entries[this.selectedIndex];
    const write = this.options.writeClipboardText;
    if (!entry || !write) return;
    const text = entry.rawDiffs.join('\n\n');
    void write(text)
      .then(() => {
        if (!this.disposed) {
          this.notice = `Copied ${entry.path} to the clipboard.`;
          this.options.requestRender();
        }
      })
      .catch(() => {
        if (!this.disposed) {
          this.notice = 'Could not copy the diff to the clipboard.';
          this.options.requestRender();
        }
      });
  }

  private meta(entries: readonly DiffOverviewEntry[]): string {
    if (entries.length === 0) return 'no changes';
    const added = entries.reduce((total, entry) => total + entry.added, 0);
    const removed = entries.reduce((total, entry) => total + entry.removed, 0);
    const files = `${entries.length} ${entries.length === 1 ? 'file' : 'files'}`;
    return `${files} · +${added} −${removed}`;
  }

  private renderContent(width: number, entries: readonly DiffOverviewEntry[]): string[] {
    if (entries.length === 0) {
      return ['', '  No file changes in this Session yet.'];
    }
    const lines: string[] = [];
    entries.forEach((entry, entryIndex) => {
      lines.push(this.renderEntryRow(entry, width, entryIndex === this.selectedIndex));
      if (!this.expandedKeys.has(entry.key)) return;
      for (const preview of entry.previews) {
        lines.push(
          ...renderTuiStructuredPreview(preview, width, {
            prefix: '    ',
            maxBodyLines: MAX_DIFF_BODY_LINES,
          }),
        );
        lines.push('');
      }
    });
    return lines;
  }

  private renderEntryRow(entry: DiffOverviewEntry, width: number, selected: boolean): string {
    const expand = this.expandedKeys.has(entry.key) ? '▾' : '▸';
    const marker =
      entry.state === 'applied'
        ? chalk.hex(colors.success)('✓')
        : entry.state === 'not-applied'
          ? chalk.hex(colors.error)('×')
          : chalk.hex(colors.warning)('•');
    const stats = `${chalk.hex(colors.success)(`+${entry.added}`)} ${chalk.hex(
      colors.error,
    )(`−${entry.removed}`)}`;
    const changes = entry.changes > 1 ? `  ${entry.changes} ${entry.changes === 1 ? 'change' : 'changes'}` : '';
    const label = `${expand} ${chalk.bold.hex(selected ? colors.signal : colors.text)(entry.path)}`;
    const row = `  ${selected ? chalk.hex(colors.signal)('>') : chalk.hex(colors.dim)('·')} ${marker} ${label} ${stats}${changes}`;
    return truncateToWidth(row, width, '…');
  }

  private keepSelectionVisible(contentLength: number, visibleRows: number): void {
    if (this.disposed) return;
    const maxStart = Math.max(0, contentLength - visibleRows);
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxStart));
    // The selected entry row is at least as far down as its index.
    const target = this.selectedIndex;
    if (target < this.scrollTop) this.scrollTop = target;
    if (target >= this.scrollTop + visibleRows) this.scrollTop = target - visibleRows + 1;
  }

  private pageStep(): number {
    return Math.max(1, this.viewportRows - 1);
  }

  private renderFooter(entries: readonly DiffOverviewEntry[]): string {
    const keybindings = this.options.keybindings ?? getDefaultTuiKeybindingRegistry();
    const close = `Esc close`;
    const parts = [
      this.notice ?? '',
      entries.length > 0
        ? `↑↓ navigate · ${formatTuiKeybinding('interaction.scroll-up', keybindings)}/${formatTuiKeybinding(
            'interaction.scroll-down',
            keybindings,
          )} scroll · Enter expand · c copy`
        : '',
      close,
    ].filter(Boolean);
    return renderTuiActionHint(parts.join(' · '));
  }
}
