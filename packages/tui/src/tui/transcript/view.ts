import { formatTokensPerSecond } from '../rendering/output-rate.js';
import { Markdown, Text } from '../engine/public.js';
import { projectAssistantContentForTerminal } from '../../application/assistant-content.js';
import { formatTuiDuration } from '../rendering/duration.js';
import type { Component } from '../rendering/component.js';
import { stripAnsi, truncateToWidth, visibleWidth } from '../rendering/text.js';
import { sanitizeTerminalText } from '../rendering/terminal-text.js';
import { wrapLiteralUserText } from './presentation/literal-text.js';
import type { TranscriptAttachment, TranscriptCell } from './model.js';
import { resolveTranscriptCellDisplayMode } from './model.js';
import {
  TranscriptPresentationController,
  type TranscriptDisplayModeResolver,
  type TranscriptMainMode,
} from './presentation/state.js';
import {
  TranscriptProjectionWindow,
  type TranscriptProjectionSource,
} from './projection-window.js';
import {
  formatTranscriptToolIdentity,
  normalizeToolName,
  resolveTranscriptToolDefinition,
  resolveTranscriptToolFailedAction,
} from './tool-definitions.js';
import { isBackgroundBashTranscriptCell, presentTranscriptToolEvidence } from './tool-evidence.js';
import { formatTuiToolSummary } from './presentation/tool-summary.js';
import { highlightSyntaxLines } from './presentation/syntax-highlight.js';
import { renderTuiAgentTeamSummary } from '../agent-team/summary.js';
import { renderTuiStructuredPreview } from './presentation/structured-preview.js';
import { renderTranscriptInspection } from './inspection.js';
import { renderDeliveredAssets } from './delivered-assets.js';
import {
  tuiChalk as chalk,
  tuiColors as colors,
  tuiMarkdownTheme as markdownTheme,
  tuiStreamingMarkdownTheme as streamingMarkdownTheme,
} from '../theme/runtime.js';
import { highlightTuiShellCommand } from '../theme/shell-command.js';
import { renderShellBlock } from './shell-block.js';
import {
  StreamingPresentationPacer,
  type StreamingPresentationClock,
} from './streaming-presentation.js';

const ASSISTANT_ANCHOR_WIDTH = 2;
const ASSISTANT_ANCHOR_MARKER = '●';
const OSC133_ZONE_START = '\x1b]133;A\x07';
const OSC133_ZONE_END = '\x1b]133;B\x07';
const OSC133_ZONE_FINAL = '\x1b]133;C\x07';
/**
 * Claude Code marks warnings, errors and notices with a `∷` so they are easy
 * to tell apart from the assistant's replies. Here those arrive as the
 * `warning`, `error`, and local-notice (`final-summary`) transcript cells;
 * assistant, user and other cells stay unmarked.
 */
const NOTICE_MARK = '∷';

/** Width of the two-space indent rendered before every tool row. */
const TOOL_ROW_CONNECTOR_WIDTH = 2;
/** Below this the command is too clipped to identify, so keep the row uniform instead. */
const MIN_SHELL_COMMAND_WIDTH = 12;
/**
 * Append-only rendering keeps at most this many final rows before trimming rows
 * that already sit in native scrollback, so frame cost stays bounded in long sessions.
 */
const APPEND_ONLY_RETAINED_ROWS = { high: 3_000, low: 1_500 } as const;
/** Child calls kept visible below a running `run_code` program in compact mode. */
const PTC_RUNNING_CHILD_LIMIT = 3;
/** Failed or interrupted child calls kept below a finished program in compact mode. */
const PTC_PROBLEM_CHILD_LIMIT = 3;
/** Leave room for the program description before giving up on keeping the row metadata. */
const MIN_PTC_DESCRIPTION_WIDTH = 8;

/** A place in the conversation that survives a change of width. */
export interface TranscriptAnchor {
  readonly key: string;
  readonly offset: number;
  readonly rows: number;
}

export class TranscriptView implements Component {
  private readonly unitCache = new Map<
    string,
    {
      signature: string;
      width: number;
      lines: readonly string[];
    }
  >();
  private readonly markdownComponents = new Map<string, Markdown>();
  // The theme each cached component was built with; a different theme needs a fresh component.
  private readonly markdownThemes = new Map<string, typeof markdownTheme>();
  private frameCache:
    | {
        signature: string;
        width: number;
        lines: string[];
        source?: TranscriptProjectionSource;
        sourceRevision?: number;
        presentationRevision: number;
        appendOnly: boolean;
        stableRows: number;
      }
    | undefined;
  private performanceSnapshot = {
    sourceUnits: 0,
    projectedCells: 0,
    projectedUnits: 0,
    renderedUnits: 0,
    hiddenTurns: 0,
    foldedCells: 0,
    projectionVisitedCells: 0,
    windowRolls: 0,
    unitCacheEntries: 0,
    unitCacheHits: 0,
    unitCacheMisses: 0,
  };
  private frameUnitCacheHits = 0;
  private frameUnitCacheMisses = 0;
  private readonly projectionWindow: TranscriptProjectionWindow;
  /** Used while the view owns its scrolling, so earlier turns can be reached. */
  private readonly scrollableWindow: TranscriptProjectionWindow;

  private readonly displayModes: TranscriptDisplayModeResolver;
  private readonly workspaceDir: string;
  private readonly appendOnly: () => boolean;
  private readonly retainedRows: { readonly high: number; readonly low: number };
  private stableRows = 0;
  /** First cell kept after trimming final rows in append-only mode. */
  private trimmedBeforeCellId: string | undefined;
  private discardedRows = 0;
  /** Paces re-presenting streaming assistant text; absent without a way to render later. */
  private readonly streamingPresentation: StreamingPresentationPacer | undefined;
  /** Whether the frame being rendered re-presented a unit's earlier lines. */
  private frameHeldStreamingUnit = false;

  constructor(
    private readonly cells:
      | (() => readonly TranscriptCell[] | TranscriptProjectionSource)
      | TranscriptProjectionSource,
    options: {
      maxInitialTurns?: number;
      maxCellsPerTurn?: number;
      maxProjectedTurns?: number;
      maxProjectedCells?: number;
      /**
       * Window for a view that scrolls itself (fullscreen). Older turns have no
       * terminal scrollback to live in, so this one is much wider.
       */
      scrollable?: {
        maxInitialTurns: number;
        maxCellsPerTurn: number;
        maxProjectedTurns: number;
        maxProjectedCells: number;
      };
      displayModes?: TranscriptDisplayModeResolver;
      workspaceDir?: string;
      /**
       * Regular terminal mode writes rendered rows into native scrollback, which
       * cannot be edited. Its projection must only grow at the end.
       */
      appendOnly?: () => boolean;
      /** Final-row bounds for trimming append-only output; defaults suit a terminal session. */
      retainedRows?: { readonly high: number; readonly low: number };
      /**
       * Schedules a later frame. When present, a streaming assistant unit may
       * re-present its last lines for a short interval sized by its render cost,
       * and this callback delivers the trailing frame with the newest text.
       */
      requestRender?: () => void;
      /** Test clock for streaming presentation pacing. */
      streamingPresentationClock?: StreamingPresentationClock;
    } = {},
  ) {
    this.streamingPresentation = options.requestRender
      ? new StreamingPresentationPacer(options.requestRender, options.streamingPresentationClock)
      : undefined;
    this.appendOnly = options.appendOnly ?? (() => false);
    this.retainedRows = options.retainedRows ?? APPEND_ONLY_RETAINED_ROWS;
    this.displayModes = options.displayModes ?? new TranscriptPresentationController();
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.projectionWindow = new TranscriptProjectionWindow(
      options.maxInitialTurns ?? 30,
      options.maxCellsPerTurn ?? 120,
      options.maxProjectedTurns ?? (options.maxInitialTurns ?? 30) * 2,
      options.maxProjectedCells ?? 1_000,
    );
    this.scrollableWindow = options.scrollable
      ? new TranscriptProjectionWindow(
          options.scrollable.maxInitialTurns,
          options.scrollable.maxCellsPerTurn,
          options.scrollable.maxProjectedTurns,
          options.scrollable.maxProjectedCells,
        )
      : this.projectionWindow;
  }

  invalidate(): void {
    this.streamingPresentation?.reset();
    this.unitCache.clear();
    for (const markdown of this.markdownComponents.values()) markdown.invalidate();
    this.frameCache = undefined;
  }

  dispose(): void {
    this.trimmedBeforeCellId = undefined;
    this.discardedRows = 0;
    this.streamingPresentation?.reset();
    this.unitCache.clear();
    this.markdownComponents.clear();
    this.markdownThemes.clear();
    this.frameCache = undefined;
    this.projectionWindow.reset();
    this.scrollableWindow.reset();
  }

  /** Where each unit of the latest render starts, to find a place again after re-wrapping. */
  private unitSpans: Array<{ key: string; row: number; rows: number }> = [];

  /** The unit drawn on `row`, and how far into it that row is. */
  anchorAt(row: number): TranscriptAnchor | undefined {
    for (let index = this.unitSpans.length - 1; index >= 0; index -= 1) {
      const span = this.unitSpans[index]!;
      if (span.row <= row) return { key: span.key, offset: row - span.row, rows: span.rows };
    }
    return undefined;
  }

  /** The row of the latest render that shows what `anchor` pointed at. */
  rowOf(anchor: TranscriptAnchor): number | undefined {
    const span = this.unitSpans.find((candidate) => candidate.key === anchor.key);
    if (!span) return undefined;
    // Re-wrapping changes a unit's height; keep the same share of it above the reader.
    const offset = Math.round((anchor.offset / Math.max(1, anchor.rows)) * span.rows);
    return span.row + Math.min(offset, Math.max(0, span.rows - 1));
  }

  /** Tool rows the reader opened or closed with a click, by unit key. */
  private readonly clickedUnits = new Map<string, 'open' | 'closed'>();
  /** Every unit with tool calls in the latest render, by its first row. */
  private toolRows = new Map<
    number,
    { unit: TranscriptRenderUnit; next?: TranscriptRenderUnit; width: number; rows: number }
  >();

  /**
   * Answer a click on the tool row drawn on `row` of the latest render: show
   * all of it if there is more to see, otherwise fold it to its heading.
   * Returns what it did, or undefined for a row that is no tool row.
   */
  toggleRow(row: number): 'opened' | 'closed' | undefined {
    const hit = this.toolRows.get(row);
    if (!hit) return undefined;
    const key = renderUnitKey(hit.unit);
    const show = (mode: 'open' | 'closed') => {
      this.clickedUnits.set(key, mode);
      this.unitCache.delete(key);
      this.frameCache = undefined;
    };
    if (this.clickedUnits.get(key) !== 'open') {
      show('open');
      const signature = renderUnitSignature(hit.unit);
      if (this.renderUnit(hit.unit, hit.next, hit.width, signature).length > hit.rows) {
        return 'opened';
      }
    }
    show('closed');
    return 'closed';
  }

  render(width: number): string[] {
    const sourceCells = this.resolveCells();
    const normalizedWidth = Math.max(0, Math.floor(width));
    const source = Array.isArray(sourceCells)
      ? undefined
      : (sourceCells as TranscriptProjectionSource);
    const sourceRevision = source?.revision;
    if (this.frameCache && this.frameCache.source !== source) this.invalidate();
    const presentationRevision = this.displayModes.revision;
    const appendOnly = this.appendOnly();
    if (
      source &&
      sourceRevision !== undefined &&
      this.frameCache?.source === source &&
      this.frameCache.sourceRevision === sourceRevision &&
      this.frameCache.presentationRevision === presentationRevision &&
      this.frameCache.appendOnly === appendOnly &&
      this.frameCache.width === normalizedWidth
    ) {
      this.stableRows = this.frameCache.stableRows;
      return this.frameCache.lines;
    }

    const window = appendOnly ? this.projectionWindow : this.scrollableWindow;
    const projection = window.project(sourceCells, { appendOnly });
    let projectedCells = projection.cells;
    if (!appendOnly) this.trimmedBeforeCellId = undefined;
    if (this.trimmedBeforeCellId) {
      const firstKept = projectedCells.findIndex((cell) => cell.id === this.trimmedBeforeCellId);
      // The source was replaced (new or switched Session); start from its projection.
      if (firstKept < 0) this.trimmedBeforeCellId = undefined;
      else projectedCells = projectedCells.slice(firstKept);
    }
    const trimmed = this.trimmedBeforeCellId !== undefined;
    const units = createRenderUnits(projectedCells);
    const unitSignatures = units.map((unit) => renderUnitSignature(unit, source));
    const frameSignature = `${presentationRevision}\u001C${
      projection.hiddenTurns
    }\u001C${appendOnly ? 'append' : 'window'}\u001C${
      this.trimmedBeforeCellId ?? ''
    }\u001C${unitSignatures.join('\u001F')}`;
    if (
      this.frameCache?.width === normalizedWidth &&
      this.frameCache.signature === frameSignature
    ) {
      this.stableRows = this.frameCache.stableRows;
      return this.frameCache.lines;
    }

    this.resetFrameCacheMetrics();
    this.frameHeldStreamingUnit = false;
    const activeUnitKeys = new Set<string>();
    let lines: string[] =
      projection.hiddenTurns > 0 && !trimmed
        ? [
            chalk.hex(colors.muted)(
              `↑ ${projection.hiddenTurns} earlier turns omitted from live projection`,
            ),
            ' ',
          ]
        : [];
    // Rows before the first unit that can still change are final. Everything at
    // or after it stays live: its text may change, so it must not enter history.
    let stableRows = lines.length;
    let frontierOpen = true;
    let blockStart = lines.length;
    const unitRowStarts: number[] = [];
    this.toolRows = new Map();
    this.unitSpans = [];
    units.forEach((unit, index) => {
      const next = units[index + 1];
      const key = renderUnitKey(unit);
      activeUnitKeys.add(key);
      const rendered = this.renderUnit(unit, next, normalizedWidth, unitSignatures[index] ?? '');
      const connectedToNext = isConnectedRenderUnit(unit, next);
      const rowsStart = lines.length;
      unitRowStarts.push(rowsStart);
      lines.push(...rendered);
      this.unitSpans.push({ key, row: rowsStart, rows: rendered.length });
      if (rendered.length > 0 && renderUnitCells(unit).some((cell) => cell.kind === 'tool')) {
        this.toolRows.set(rowsStart, { unit, next, width: normalizedWidth, rows: rendered.length });
      }
      if (frontierOpen) {
        const finalRows = this.finalRowCount(unit, next, rendered.length);
        if (finalRows >= rendered.length) {
          stableRows = lines.length;
        } else {
          // A separator belongs to the block after it; keep it live with a live block.
          stableRows = finalRows > 0 ? rowsStart + finalRows : blockStart;
          frontierOpen = false;
        }
      }
      blockStart = lines.length;
      if (
        next &&
        rendered.length > 0 &&
        !connectedToNext &&
        !isGluedRenderUnit(unit, next) &&
        !isPendingSteerUnit(next)
      ) {
        lines.push(' ');
      }
    });
    if (appendOnly && stableRows > this.retainedRows.high) {
      // Drop whole leading units that are final and far above the screen. Retained
      // units render independently of earlier ones, so the result is an exact suffix.
      const target = Math.min(stableRows, lines.length - this.retainedRows.low);
      let cutUnit = -1;
      // A cut must never land between a run_code program and its child calls.
      const safeCuts = ptcSafeCutUnits(units, projectedCells);
      for (let index = 1; index < units.length; index += 1) {
        if ((unitRowStarts[index] ?? Infinity) > target) break;
        if (safeCuts && !safeCuts[index]) continue;
        cutUnit = index;
      }
      const cut = cutUnit > 0 ? units[cutUnit] : undefined;
      const cutRow = unitRowStarts[cutUnit] ?? 0;
      if (cut && cutRow > 0) {
        this.trimmedBeforeCellId = renderUnitCells(cut)[0]?.id;
        this.discardedRows += cutRow;
        lines = lines.slice(cutRow);
        stableRows -= cutRow;
      }
    }
    this.pruneUnitCaches(activeUnitKeys);
    this.stableRows = stableRows;
    // A frame that re-presented earlier streaming lines is behind its source;
    // the trailing render must build it again rather than reuse it.
    this.frameCache = this.frameHeldStreamingUnit
      ? undefined
      : {
          signature: frameSignature,
          width: normalizedWidth,
          lines,
          source,
          sourceRevision,
          presentationRevision,
          appendOnly,
          stableRows,
        };
    this.performanceSnapshot = {
      sourceUnits: sourceCells.length,
      projectedCells: projection.cells.length,
      projectedUnits: units.length,
      renderedUnits: units.length,
      hiddenTurns: projection.hiddenTurns,
      foldedCells: projection.foldedCells,
      projectionVisitedCells: projection.visitedCells,
      windowRolls: projection.windowRolls,
      unitCacheEntries: this.unitCache.size,
      unitCacheHits: this.frameUnitCacheHits,
      unitCacheMisses: this.frameUnitCacheMisses,
    };
    return lines;
  }

  /**
   * Leading rows of the latest render that later updates cannot change. Rows
   * after this boundary belong to a step that is still running or streaming, or
   * to the last execution step whose connector depends on what follows.
   */
  getStableRowCount(): number {
    return this.stableRows;
  }

  /** Whether append-only output no longer starts at the projection's first cell. */
  isTrimmed(): boolean {
    return this.trimmedBeforeCellId !== undefined;
  }

  /** Leading rows dropped from append-only output since the previous call. */
  takeDiscardedRows(): number {
    const rows = this.discardedRows;
    this.discardedRows = 0;
    return rows;
  }

  private finalRowCount(
    unit: TranscriptRenderUnit,
    next: TranscriptRenderUnit | undefined,
    renderedRows: number,
  ): number {
    if (isPendingSteerUnit(unit)) return 0;
    // A PTC child left running under a settled program renders as interrupted,
    // so only the program decides whether the group can still change.
    const cells = unit.kind === 'ptc-group' ? [unit.cell] : renderUnitCells(unit);
    // A submitted prompt stays pending for the whole turn, but its rows do not
    // depend on that status.
    if (cells.some((cell) => cell.kind !== 'user' && isMutableCell(cell))) {
      if (
        unit.kind === 'cell' &&
        (unit.cell.kind === 'assistant' || unit.cell.kind === 'assistant-preamble')
      ) {
        // Committed Markdown blocks never re-render while text is appended.
        const markdown = this.markdownComponents.get(renderUnitKey(unit));
        return Math.min(renderedRows, markdown?.getStableLineCount() ?? 0);
      }
      return 0;
    }
    // The last execution step's connector and rail change when the next step arrives.
    if (!next && cells.some(isExecutionCell)) return 0;
    return renderedRows;
  }

  getPerformanceSnapshot(): {
    sourceUnits: number;
    projectedCells: number;
    projectedUnits: number;
    renderedUnits: number;
    hiddenTurns: number;
    foldedCells: number;
    projectionVisitedCells: number;
    windowRolls: number;
    unitCacheEntries: number;
    unitCacheHits: number;
    unitCacheMisses: number;
  } {
    return { ...this.performanceSnapshot };
  }

  toggleDetailMode(): TranscriptMainMode {
    const mode = this.displayModes.toggleMainMode?.() ?? 'compact';
    this.frameCache = undefined;
    return mode;
  }

  private renderUnit(
    unit: TranscriptRenderUnit,
    next: TranscriptRenderUnit | undefined,
    width: number,
    dataSignature: string,
  ): readonly string[] {
    const connectedToNext = isConnectedRenderUnit(unit, next);
    const key = renderUnitKey(unit);
    const presentationSignature = this.presentationSignature(unit);
    const signature = `${presentationSignature}:${dataSignature}:${
      connectedToNext ? 'connected' : 'closed'
    }`;
    const cached = this.unitCache.get(key);
    if (cached?.width === width && cached.signature === signature) {
      this.frameUnitCacheHits += 1;
      return cached.lines;
    }
    this.frameUnitCacheMisses += 1;
    const clicked = this.clickedUnits.get(key);
    const open = clicked === 'open';
    const forced = open ? 'expanded' : clicked === 'closed' ? 'collapsed' : undefined;
    if (
      unit.kind === 'cell' &&
      (unit.cell.kind === 'assistant' || unit.cell.kind === 'assistant-preamble')
    ) {
      const assistant = this.renderAssistant(unit.cell, width);
      if (assistant.held) {
        // Earlier lines do not match this signature; never serve them from cache.
        this.unitCache.delete(key);
        this.frameHeldStreamingUnit = true;
      } else {
        this.unitCache.set(key, { signature, width, lines: assistant.lines });
      }
      return assistant.lines;
    }
    const groupKey =
      unit.kind === 'execution-wave'
        ? (unit.cells.find((cell) => cell.kind === 'tool')?.id ?? undefined)
        : undefined;
    const content =
      unit.kind === 'execution-wave'
        ? this.renderExecutionWave(unit.cells, width, connectedToNext, groupKey, clicked)
        : unit.kind === 'ptc-group'
          ? renderPtcGroup(
              unit.cell,
              unit.children,
              width,
              connectedToNext,
              forced ?? resolvePtcGroupMode(unit.cell, this.resolveDisplayMode(unit.cell)),
            )
          : renderCell(
              unit.cell,
              width,
              connectedToNext,
              (cell) => forced ?? this.resolveDisplayMode(cell, groupKey),
              this.workspaceDir,
              this.mainMode() === 'detailed',
            );
    const rendered = content;
    this.unitCache.set(key, {
      signature,
      width,
      lines: rendered,
    });
    return rendered;
  }

  private renderAssistant(
    cell: TranscriptCell,
    width: number,
  ): { lines: readonly string[]; held: boolean } {
    const key = `cell:${cell.id}`;
    const streaming = isMutableCell(cell);
    const normalizedWidth = Math.max(0, Math.floor(width));
    const pacer = this.streamingPresentation;
    if (!streaming || normalizedWidth === 0) pacer?.release(key);
    if (normalizedWidth === 0) return { lines: [], held: false };
    const heldLines = streaming ? pacer?.held(key, normalizedWidth) : undefined;
    if (heldLines) return { lines: heldLines, held: true };
    const startedAtMs = pacer?.now() ?? 0;
    const lines = this.renderAssistantLines(cell, key, normalizedWidth);
    if (streaming && pacer) {
      pacer.commit(key, normalizedWidth, lines, pacer.now() - startedAtMs);
    }
    return { lines, held: false };
  }

  private renderAssistantLines(
    cell: TranscriptCell,
    key: string,
    normalizedWidth: number,
  ): readonly string[] {
    const theme = isMutableCell(cell) ? streamingMarkdownTheme : markdownTheme;
    const content = projectAssistantContentForTerminal(cell.content);
    let markdown = this.markdownComponents.get(key);
    // Settling a streamed cell keeps its component when the theme is unchanged, so committed
    // blocks are not lexed and highlighted again when the turn finishes.
    if (!markdown || this.markdownThemes.get(key) !== theme) {
      markdown = new Markdown(content.text, 0, 0, theme, {
        color: (text) => chalk.hex(colors.text)(text),
      });
      this.markdownComponents.set(key, markdown);
      this.markdownThemes.set(key, theme);
    } else {
      markdown.setText(content.text);
    }
    const contentWidth = Math.max(1, normalizedWidth - ASSISTANT_ANCHOR_WIDTH);
    const prose = markdown.render(contentWidth);
    const assets = renderDeliveredAssets(content.assets, contentWidth, this.workspaceDir);
    return wrapSemanticMessageZone(
      anchorAssistantLines(
        prose.length > 0 && assets.length > 0 ? [...prose, '', ...assets] : [...prose, ...assets],
        normalizedWidth,
      ),
    );
  }

  private resolveCells(): readonly TranscriptCell[] | TranscriptProjectionSource {
    return typeof this.cells === 'function' ? this.cells() : this.cells;
  }

  private resolveDisplayMode(cell: TranscriptCell, groupKey?: string) {
    return this.displayModes.resolveMainDisplayMode(cell, groupKey);
  }

  private mainMode(): TranscriptMainMode {
    return this.displayModes.mainMode ?? 'compact';
  }

  /**
   * Render a turn's execution wave — the consecutive Tool Calls with the
   * Thinking cells woven between them — as one calm summary row. Each category
   * of work ("Ran 5 commands", "Read 3 files", "Searched 2 searches · 2 failed")
   * keeps its own count in first-appearance order. In the normal (compact)
   * stream only the header is shown; the full member detail in original order
   * is revealed in detailed mode or when this wave is expanded. The member
   * cells are untouched — this only reads them.
   */
  private renderExecutionWave(
    cells: readonly TranscriptCell[],
    width: number,
    connectedToNext: boolean,
    groupKey: string | undefined,
    clicked?: 'open' | 'closed',
  ): string[] {
    const tools = cells.filter((cell) => cell.kind === 'tool');
    const header = buildWaveHeader(tools);
    const lines: string[] = header ? renderToolRow(header, width) : [];
    // Failed calls never fold into the summary: each gets its own red line.
    for (const cell of tools) {
      if (cell.status === 'failed') lines.push(renderFailedToolLine(cell, width));
    }
    const groupRail = '  ';
    const expanded =
      clicked !== 'closed' &&
      (clicked === 'open' ||
        this.mainMode() === 'detailed' ||
        (groupKey !== undefined && this.displayModes.isGroupExpanded?.(groupKey) === true));
    if (!expanded) return lines;

    tools.forEach((cell) => {
      const displayMode =
        clicked === 'open' ? 'expanded' : this.resolveDisplayMode(cell, groupKey);
      if (displayMode === 'collapsed') return;
      const detailRail = `${groupRail}  `;
      const { summary, evidence } = renderToolSummary(cell, width, detailRail, displayMode);
      lines.push(
        truncateToWidth(
          `    ${summary}`,
          Math.max(0, width),
          chalk.hex(colors.muted)('…'),
        ),
      );
      pushToolDetailLines(lines, cell, width, groupRail, detailRail, displayMode, evidence);
    });
    return lines;
  }

  private presentationSignature(unit: TranscriptRenderUnit): string {
    const cells = renderUnitCells(unit);
    const groupKey =
      unit.kind === 'execution-wave'
        ? (unit.cells.find((cell) => cell.kind === 'tool')?.id ?? undefined)
        : undefined;
    // The main mode folds/unfolds long user prompts even though user cells
    // resolve to the same per-cell display mode in both modes.
    const userFoldDependsOnMainMode =
      unit.kind === 'cell' && unit.cell.kind === 'user'
        ? this.mainMode()
        : undefined;
    return [
      userFoldDependsOnMainMode ?? '',
      ...cells.map((cell) => this.resolveDisplayMode(cell, groupKey)),
    ].join(':');
  }

  private resetFrameCacheMetrics(): void {
    this.frameUnitCacheHits = 0;
    this.frameUnitCacheMisses = 0;
  }

  private pruneUnitCaches(activeUnitKeys: ReadonlySet<string>): void {
    for (const key of this.unitCache.keys()) {
      if (activeUnitKeys.has(key)) continue;
      this.unitCache.delete(key);
    }
    // A held streaming unit has no unit cache entry, so prune components separately.
    for (const key of this.markdownComponents.keys()) {
      if (activeUnitKeys.has(key)) continue;
      this.markdownComponents.delete(key);
      this.markdownThemes.delete(key);
    }
    this.streamingPresentation?.retain(activeUnitKeys);
  }
}

type TranscriptRenderUnit =
  | { kind: 'cell'; cell: TranscriptCell }
  /**
   * A turn's execution wave: consecutive Tool Calls with the Thinking cells
   * woven between them, collapsed into a single summary row. The member cells
   * stay intact in the store; the wave is a pure projection over their
   * positions.
   */
  | { kind: 'execution-wave'; cells: TranscriptCell[] }
  /** A `run_code` program with the child Tool Calls it made, wherever they sit in the turn. */
  | { kind: 'ptc-group'; cell: TranscriptCell; children: TranscriptCell[] };

function renderUnitCells(unit: TranscriptRenderUnit): readonly TranscriptCell[] {
  if (unit.kind === 'cell') return [unit.cell];
  if (unit.kind === 'ptc-group') return [unit.cell, ...unit.children];
  return unit.cells;
}

function renderUnitKey(unit: TranscriptRenderUnit): string {
  if (unit.kind === 'cell') return `cell:${unit.cell.id}`;
  if (unit.kind === 'ptc-group') return `ptc-group:${unit.cell.id}`;
  const firstTool = unit.cells.find((cell) => cell.kind === 'tool')?.id;
  return `execution-wave:${firstTool ?? 'empty'}`;
}

function renderUnitSignature(
  unit: TranscriptRenderUnit,
  source?: TranscriptProjectionSource,
): string {
  return renderUnitCells(unit)
    .map((cell) => {
      const revision = source?.cellRevision?.(cell);
      if (revision !== undefined) return JSON.stringify([cell.id, revision]);
      return JSON.stringify([
        cell.id,
        cell.kind,
        cell.status,
        cell.title,
        cell.content,
        cell.contentFormat,
        cell.detail,
        cell.durationMs,
        cell.updatedAtMs,
        cell.turnId,
        cell.toolCallId,
        cell.parentToolCallId,
        cell.ptcFoldedChildren,
        cell.toolErrorCode,
        cell.expanded,
        cell.displayMode,
        cell.structuredPreview,
        cell.inspection,
        cell.todoItems,
        cell.agentTeam,
        cell.attachments,
        cell.userPresentation,
      ]);
    })
    .join('\u001D');
}

function isMutableCell(cell: TranscriptCell): boolean {
  if (cell.status === 'pending' || cell.status === 'running') return true;
  // 'blocked' means "waiting for the user", which only an inline decision can do.
  // A blocked prompt or reply never changes again, and treating it as live would
  // pin every later row behind the held-rows notice for the rest of the session.
  if (cell.status !== 'blocked') return false;
  return cell.kind === 'permission' || cell.kind === 'question';
}

/**
 * A wave is the maximal run of same-turn Tool Calls with the Thinking cells
 * woven between them: thinking is invisible filler that never breaks the wave,
 * while prose, plans, and everything else do.
 */
function isWaveCell(cell: TranscriptCell): boolean {
  return cell.kind === 'tool' || cell.kind === 'thinking';
}

function createRenderUnits(projectedCells: readonly TranscriptCell[]): TranscriptRenderUnit[] {
  const ptc = collectPtcGroups(projectedCells);
  // PTC children render only under their program and never join a wave.
  const cells = ptc ? projectedCells.filter((cell) => !ptc.absorbed.has(cell.id)) : projectedCells;
  const units: TranscriptRenderUnit[] = [];
  let index = 0;
  while (index < cells.length) {
    const cell = cells[index];
    const ptcChildren = cell ? ptc?.children.get(cell.id) : undefined;
    if (cell && ptcChildren) {
      units.push({ kind: 'ptc-group', cell, children: ptcChildren });
      index += 1;
      continue;
    }
    if (cell && isWaveCell(cell)) {
      const wave = [cell];
      let cursor = index + 1;
      while (cursor < cells.length) {
        const next = cells[cursor];
        if (!next || !isWaveCell(next) || !isSameExecutionTurn(cell, next)) break;
        wave.push(next);
        cursor += 1;
      }
      // Two or more tools read as one summary row; a lone tool (or only
      // thinking) keeps its individual presentation.
      const toolCount = wave.filter((candidate) => candidate.kind === 'tool').length;
      if (toolCount >= 2) units.push({ kind: 'execution-wave', cells: wave });
      else for (const waveCell of wave) units.push({ kind: 'cell', cell: waveCell });
      index = cursor;
      continue;
    }
    if (cell) units.push({ kind: 'cell', cell });
    index += 1;
  }
  return units;
}

type WavePartKey =
  | 'shell'
  | 'read'
  | 'search'
  | 'list'
  | 'edit'
  | 'write'
  | 'task'
  | 'mcp'
  | 'web'
  | 'other';

const WAVE_PART_PRESENTATION: Record<
  WavePartKey,
  {
    readonly done: string;
    readonly running: string;
    readonly singular?: string;
    readonly plural?: string;
    /** Custom label for parts whose wording breaks the "Verb N noun" shape. */
    readonly format?: (calls: number, running: boolean) => string;
  }
> = {
  shell: { done: 'Ran', running: 'Running', singular: 'command', plural: 'commands' },
  read: { done: 'Read', running: 'Reading', singular: 'file', plural: 'files' },
  search: { done: 'Searched', running: 'Searching', singular: 'search', plural: 'searches' },
  list: { done: 'Listed', running: 'Listing', singular: 'path', plural: 'paths' },
  edit: { done: 'Edited', running: 'Editing', singular: 'file', plural: 'files' },
  write: { done: 'Wrote', running: 'Writing', singular: 'file', plural: 'files' },
  task: {
    done: 'Started',
    running: 'Starting',
    singular: 'background task',
    plural: 'background tasks',
  },
  mcp: { done: 'Called', running: 'Calling', singular: 'tool', plural: 'tools' },
  web: {
    done: 'Searched',
    running: 'Searching',
    format: (calls, running) =>
      running ? 'Searching the Web' : calls === 1 ? 'Searched the Web' : `Searched the Web ${calls} times`,
  },
  other: { done: 'Ran', running: 'Running', singular: 'tool', plural: 'tools' },
};

function wavePartCategory(cell: TranscriptCell): WavePartKey {
  const title = cell.title?.trim().toLocaleLowerCase().replaceAll('-', '_');
  if (title === 'bash' || title === 'run' || title === 'execute' || title === 'shell') return 'shell';
  if (
    title === 'edit' ||
    title === 'edit_file' ||
    title === 'apply_patch' ||
    title === 'multiedit' ||
    title === 'multi_edit'
  ) {
    return 'edit';
  }
  if (title === 'write' || title === 'write_file') return 'write';
  if (title === 'task' || title === 'task_spawn' || title === 'delegate' || title === 'spawn_agent') {
    return 'task';
  }
  if (title === 'web_search' || title === 'websearch' || title === 'web_research') return 'web';
  if (title === 'mcp' || title?.startsWith('mcp_')) return 'mcp';
  if (title === 'read' || title === 'read_file' || title === 'readfile') return 'read';
  if (title === 'grep' || title === 'search') return 'search';
  if (title === 'glob' || title === 'list' || title === 'list_files') return 'list';
  return 'other';
}

/**
 * Build the wave's single muted summary row: one part per category of work in
 * first-appearance order ("Read 2 files · Ran 1 command"). Failed calls are
 * excluded — they render their own red line and never fold into this summary.
 */
function buildWaveHeader(tools: readonly TranscriptCell[]): string {
  const partsByCategory = new Map<WavePartKey, TranscriptCell[]>();
  for (const cell of tools) {
    if (cell.status === 'failed') continue;
    const key = wavePartCategory(cell);
    const part = partsByCategory.get(key);
    if (part) part.push(cell);
    else partsByCategory.set(key, [cell]);
  }
  return Array.from(partsByCategory.entries())
    .map(([key, partCells]) => {
      const presentation = WAVE_PART_PRESENTATION[key];
      const running = partCells.filter(
        (cell) => cell.status === 'pending' || cell.status === 'running',
      );
      const runningAny = running.length > 0;
      const interrupted = partCells.filter((cell) => cell.status === 'cancelled').length;
      const operations = new Set(
        partCells.map((cell) => JSON.stringify([normalizeToolName(cell.title), cell.content])),
      ).size;
      const noun = operations === 1 ? presentation.singular : presentation.plural;
      const label = presentation.format
        ? presentation.format(partCells.length, runningAny)
        : `${runningAny ? presentation.running : presentation.done} ${operations} ${noun}`;
      let part = chalk.hex(colors.muted)(label);
      // While the part is running, the settled calls are the progress the
      // composer's "Running…" line cannot show: `Reading 2/3 files` instead
      // of a row that stands still (the counts are per call, replacing the
      // calls suffix so the row does not stutter).
      if (runningAny && !presentation.format) {
        const settled = partCells.filter((cell) => cell.status === 'succeeded').length;
        const total = partCells.length;
        if (settled > 0 && settled < total) {
          part = chalk.hex(colors.muted)(
            `${presentation.running} ${settled}/${total} ${total === 1 ? presentation.singular : presentation.plural}`,
          );
        }
      }
      if (interrupted > 0) part += chalk.hex(colors.muted)(` · ${interrupted} interrupted`);
      if (!presentation.format && partCells.length > operations) {
        part += chalk.hex(colors.muted)(` · ${partCells.length} calls`);
      }
      return part;
    })
    .join(chalk.hex(colors.muted)(' · '));
}


type PtcGroupMode = 'collapsed' | 'compact' | 'expanded';
type PtcChildState = 'running' | 'succeeded' | 'failed' | 'interrupted';

/**
 * Group each `run_code` program with the child calls it made in the same turn.
 * Children are matched by id, not position: permission receipts or other rows
 * may sit between them in the store. A child whose program is not projected
 * stays a regular row.
 */
function collectPtcGroups(cells: readonly TranscriptCell[]):
  | {
      readonly children: ReadonlyMap<string, TranscriptCell[]>;
      readonly absorbed: ReadonlySet<string>;
    }
  | undefined {
  const programs = new Map<string, TranscriptCell>();
  for (const cell of cells) {
    if (cell.kind === 'tool' && cell.toolCallId && isRunCodeCell(cell)) {
      programs.set(ptcProgramKey(cell.turnId, cell.toolCallId), cell);
    }
  }
  if (programs.size === 0) return undefined;
  const children = new Map<string, TranscriptCell[]>();
  for (const program of programs.values()) children.set(program.id, []);
  const absorbed = new Set<string>();
  for (const cell of cells) {
    if (cell.kind !== 'tool' || !cell.parentToolCallId) continue;
    const program = programs.get(ptcProgramKey(cell.turnId, cell.parentToolCallId));
    if (!program || program === cell) continue;
    children.get(program.id)?.push(cell);
    absorbed.add(cell.id);
  }
  return { children, absorbed };
}

function ptcProgramKey(turnId: string | undefined, toolCallId: string): string {
  return `${turnId ?? ''}\u0000${toolCallId}`;
}

function isRunCodeCell(cell: TranscriptCell): boolean {
  return normalizeToolName(cell.title) === 'run_code';
}

/**
 * Append-only trimming restarts the projection at the cut cell. A cut between a
 * program and one of its later children would turn that child into a new
 * top-level row, so such cuts are skipped.
 */
function ptcSafeCutUnits(
  units: readonly TranscriptRenderUnit[],
  cells: readonly TranscriptCell[],
): boolean[] | undefined {
  if (!units.some((unit) => unit.kind === 'ptc-group' && unit.children.length > 0)) {
    return undefined;
  }
  const positions = new Map(cells.map((cell, index) => [cell.id, index] as const));
  let lastChild = -1;
  return units.map((unit) => {
    const start = positions.get(renderUnitCells(unit)[0]?.id ?? '') ?? -1;
    const safe = lastChild < start;
    if (unit.kind === 'ptc-group') {
      for (const child of unit.children) {
        lastChild = Math.max(lastChild, positions.get(child.id) ?? -1);
      }
    }
    return safe;
  });
}

/**
 * Compact is the default view of a program. The main presentation reports
 * every compact Tool row as collapsed, so only an explicit cell choice
 * reduces a program to its heading.
 */
function resolvePtcGroupMode(
  cell: TranscriptCell,
  resolved: ReturnType<typeof resolveTranscriptCellDisplayMode>,
): PtcGroupMode {
  if (resolved === 'expanded') return 'expanded';
  if (cell.displayMode === 'collapsed' || cell.expanded === false) return 'collapsed';
  return 'compact';
}

function resolvePtcChildState(child: TranscriptCell, program: TranscriptCell): PtcChildState {
  if (child.status === 'failed') return 'failed';
  if (child.status === 'cancelled') return 'interrupted';
  if (child.status === 'succeeded' || child.status === 'resolved') return 'succeeded';
  // History keeps the last snapshot of a child cut off by a crash or abort.
  return isMutableCell(program) ? 'running' : 'interrupted';
}

function renderPtcGroup(
  program: TranscriptCell,
  children: readonly TranscriptCell[],
  width: number,
  connectedToNext: boolean,
  mode: PtcGroupMode,
): string[] {
  const entries = children.map((cell) => ({ cell, state: resolvePtcChildState(cell, program) }));
  const input = readRunCodeInput(program.content);
  const lines = renderToolRow(renderPtcHeader(program, entries, input.description, width), width);
  if (mode === 'collapsed') return lines;

  const groupRail = '  ';
  const blockRail = `${groupRail}  `;
  const running = isMutableCell(program);

  if (mode === 'expanded') {
    if (input.code?.trim()) {
      const prefix = blockRail;
      lines.push(
        ...highlightSyntaxLines(input.code.replace(/\n+$/u, ''), 'javascript').map((line) =>
          truncateToWidth(`${prefix}${line}`, Math.max(0, width), chalk.hex(colors.muted)('…')),
        ),
      );
    }
    const foldedCalls = program.ptcFoldedChildren?.calls ?? 0;
    if (foldedCalls > 0) {
      lines.push(
        truncateToWidth(
          `${blockRail}${chalk.hex(
            colors.muted,
          )(`… ${foldedCalls} earlier ${foldedCalls === 1 ? 'call' : 'calls'} folded`)}`,
          Math.max(0, width),
          chalk.hex(colors.muted)('…'),
        ),
      );
    }
    entries.forEach(({ cell, state }) => {
      lines.push(renderPtcChildRow(cell, state, blockRail, width, false));
      if (state === 'failed' && cell.detail?.trim()) {
        lines.push(...renderExecutionDetail(cell.detail, width, blockRail));
      }
    });
    if (program.detail?.trim())
      lines.push(...renderExecutionDetail(program.detail, width, blockRail));
    return lines;
  }

  const rows: string[] = [];
  if (running) {
    const visible = entries.slice(-PTC_RUNNING_CHILD_LIMIT);
    const earlier = entries.length - visible.length + (program.ptcFoldedChildren?.calls ?? 0);
    if (earlier > 0) {
      rows.push(
        chalk.hex(colors.muted)(`… ${earlier} earlier ${earlier === 1 ? 'call' : 'calls'}`),
      );
    }
    rows.push(...visible.map(({ cell, state }) => renderPtcChildLabel(cell, state, true)));
  } else {
    const problems = entries.filter(({ state }) => state === 'failed' || state === 'interrupted');
    const visible = problems.slice(0, PTC_PROBLEM_CHILD_LIMIT);
    rows.push(...visible.map(({ cell, state }) => renderPtcChildLabel(cell, state, true)));
    const folded = program.ptcFoldedChildren;
    const more =
      problems.length - visible.length + (folded ? folded.failed + folded.interrupted : 0);
    if (more > 0) rows.push(chalk.hex(colors.muted)(`… ${more} more`));
  }
  rows.forEach((row) => {
    lines.push(
      truncateToWidth(`${blockRail}${row}`, Math.max(0, width), chalk.hex(colors.muted)('…')),
    );
  });
  if (!running && program.detail?.trim()) {
    lines.push(
      ...renderExecutionDetailPreview(
        program.detail,
        width,
        blockRail,
        previewLineLimit(program),
        undefined,
        program.status === 'succeeded' ? 'head' : 'tail',
      ),
    );
  }
  return lines;
}

function renderPtcHeader(
  program: TranscriptCell,
  entries: ReadonlyArray<{ readonly state: PtcChildState }>,
  description: string | undefined,
  width: number,
): string {
  const running = isMutableCell(program);
  // A long turn may fold some children away; the summary still counts them.
  const folded = program.ptcFoldedChildren;
  const calls = entries.length + (folded?.calls ?? 0);
  const failed = entries.filter(({ state }) => state === 'failed').length + (folded?.failed ?? 0);
  const interrupted =
    entries.filter(({ state }) => state === 'interrupted').length + (folded?.interrupted ?? 0);
  const definition = resolveTranscriptToolDefinition(program.title);
  const action = running
    ? definition?.runningAction ?? 'Running code'
    : program.status === 'cancelled'
      ? 'Code interrupted'
      : program.status === 'failed'
        ? definition
          ? resolveTranscriptToolFailedAction(definition, program.toolErrorCode)
          : 'Code failed'
        : definition?.completedAction ?? 'Ran code';
  const meta = running
    ? ''
    : [
        calls > 0 ? chalk.hex(colors.muted)(` · ${calls} ${calls === 1 ? 'call' : 'calls'}`) : '',
        failed > 0 ? chalk.hex(colors.error)(` · ${failed} failed`) : '',
        interrupted > 0 ? chalk.hex(colors.muted)(` · ${interrupted} interrupted`) : '',
        isPositiveFinite(program.durationMs)
          ? chalk.hex(colors.muted)(` · ${formatDuration(program.durationMs)}`)
          : '',
      ].join('');
  const subject = description || formatTuiToolSummary(program.content);
  // A failed program keeps its own red line, like any failed tool call.
  const head =
    program.status === 'failed'
      ? chalk.hex(colors.error)(`✕ ${action}`)
      : chalk.hex(colors.muted)(action);
  if (!subject) return `${head}${meta}`;
  const available =
    width -
    TOOL_ROW_CONNECTOR_WIDTH -
    visibleWidth(action) -
    visibleWidth(meta) -
    visibleWidth(' · ');
  const fitted =
    available >= MIN_PTC_DESCRIPTION_WIDTH ? truncateToWidth(subject, available, '…') : subject;
  return `${head}${chalk.hex(colors.muted)(' · ')}${chalk.hex(colors.muted)(fitted)}${meta}`;
}

function renderPtcChildRow(
  cell: TranscriptCell,
  state: PtcChildState,
  rawPrefix: string,
  width: number,
  inlineError: boolean,
): string {
  return truncateToWidth(
    `${chalk.hex(colors.dim)(rawPrefix)}${renderPtcChildLabel(cell, state, inlineError)}`,
    Math.max(0, width),
    chalk.hex(colors.muted)('…'),
  );
}

function renderPtcChildLabel(
  cell: TranscriptCell,
  state: PtcChildState,
  inlineError: boolean,
): string {
  // An interrupted call never finished, so it keeps its in-progress verb.
  const action = formatToolAction(
    cell.title,
    state === 'running' || state === 'interrupted' ? 'running' : 'succeeded',
    cell.content,
  );
  const summary = formatTuiToolSummary(cell.content);
  if (state === 'interrupted') {
    return chalk.hex(colors.muted)(`${action}${summary ? ` ${summary}` : ''} · interrupted`);
  }
  if (state === 'failed') {
    const error = inlineError ? firstVisibleLine(cell.detail) : '';
    return chalk.hex(colors.error)(
      `✕ ${action}${summary ? ` ${summary}` : ''}${error ? ` · ${error}` : ''}`,
    );
  }
  const liveIndicator = state === 'running' ? `${chalk.hex(colors.accent)('…')} ` : '';
  return `${liveIndicator}${chalk.hex(colors.muted)(action)}${
    summary ? chalk.hex(colors.dim)(` ${summary}`) : ''
  }`;
}

function readRunCodeInput(content: string): { description?: string; code?: string } {
  const trimmed = content.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Readonly<Record<string, unknown>>;
      return {
        ...(typeof record.description === 'string'
          ? { description: firstVisibleLine(record.description) }
          : {}),
        ...(typeof record.code === 'string' ? { code: record.code } : {}),
      };
    }
    return {};
  } catch {
    // Arguments still streaming, or retained head-and-tail after the payload budget.
    const description = readJsonStringField(trimmed, 'description');
    const code = readJsonStringField(trimmed, 'code');
    return {
      ...(description !== undefined ? { description: firstVisibleLine(description) } : {}),
      ...(code !== undefined ? { code } : {}),
    };
  }
}

function readJsonStringField(json: string, field: string): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'u').exec(json);
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1] ?? ''}"`) as string;
  } catch {
    return undefined;
  }
}

function firstVisibleLine(value: string | undefined): string {
  if (!value) return '';
  return (
    sanitizeTerminalText(value)
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  );
}

/**
 * One calm summary row's worth of a Tool Call: action and target in one
 * muted format for every tool kind, plus the evidence that decides how the
 * detail below the row is presented.
 */
function renderToolSummary(
  cell: TranscriptCell,
  width: number,
  detailPrefix: string,
  displayMode: ReturnType<typeof resolveTranscriptCellDisplayMode>,
): {
  summary: string;
  evidence: ReturnType<typeof presentTranscriptToolEvidence>;
} {
  const definition = resolveTranscriptToolDefinition(cell.title);
  const evidence = presentTranscriptToolEvidence(cell, definition, {
    width,
    prefix: detailPrefix,
    displayMode,
  });
  const backgroundBash = isBackgroundBashTranscriptCell(cell);
  const title = chalk.hex(colors.muted)(
    backgroundBash
      ? formatBackgroundBashAction(cell.status)
      : formatToolAction(cell.title, cell.status, cell.content, cell.toolErrorCode),
  );
  const rawSummary = formatTuiToolSummary(cell.content);
  const isShellTool = definition?.family === 'shell';
  const toolSummary = isShellTool ? evidence.summary : rawSummary || evidence.summary;
  const target = toolSummary
    ? isShellTool
      ? `  ${styleShellSummary(
          toolSummary,
          width,
          visibleWidth(title),
          backgroundBash ? 'background' : (evidence.summaryKind ?? 'command'),
        )}`
      : chalk.hex(colors.muted)(
          definition?.summaryStyle === 'dot' ? ` · ${toolSummary}` : ` (${toolSummary})`,
        )
    : '';
  return { summary: `${title}${target}`, evidence };
}

/**
 * Render a Tool Call's detail blocks (structured preview, then its output or
 * fallback detail) under its summary row, mirroring the single-cell layout.
 */
function pushToolDetailLines(
  lines: string[],
  cell: TranscriptCell,
  width: number,
  previewPrefix: string,
  detailPrefix: string,
  displayMode: ReturnType<typeof resolveTranscriptCellDisplayMode>,
  evidence: ReturnType<typeof presentTranscriptToolEvidence>,
): void {
  if (displayMode === 'collapsed') return;
  if (cell.structuredPreview) {
    lines.push(
      ...renderTuiStructuredPreview(cell.structuredPreview, width, {
        prefix: previewPrefix,
        maxBodyLines: displayMode === 'expanded' ? 30 : 8,
      }),
    );
  }
  if (evidence.lines.length > 0 && (!cell.structuredPreview || cell.status === 'failed')) {
    lines.push(...evidence.lines);
  } else if (
    cell.detail &&
    !evidence.handlesDetail &&
    (!cell.structuredPreview || cell.status === 'failed')
  ) {
    lines.push(
      ...(displayMode === 'expanded'
        ? renderExecutionDetail(cell.detail, width, detailPrefix)
        : renderExecutionDetailPreview(
            cell.detail,
            width,
            detailPrefix,
            previewLineLimit(cell),
            undefined,
            cell.status === 'succeeded' ? 'head' : 'tail',
          )),
    );
  }
}

function renderCell(
  cell: TranscriptCell,
  width: number,
  connectedToNext: boolean,
  resolveDisplayMode: (cell: TranscriptCell) => ReturnType<typeof resolveTranscriptCellDisplayMode>,
  workspaceDir: string,
  detailed = false,
): string[] {
  if (cell.kind === 'shell') return renderShellBlock(cell, width);
  if (cell.kind === 'user') {
    return wrapSemanticMessageZone(
      cell.userPresentation === 'pending-steer'
        ? renderPendingSteerMessage(cell, width)
        : renderUserMessage(cell, width, detailed),
    );
  }

  if (cell.kind === 'assistant' || cell.kind === 'assistant-preamble') {
    const normalizedWidth = Math.max(0, Math.floor(width));
    if (normalizedWidth === 0) return [];
    const content = projectAssistantContentForTerminal(cell.content);
    const contentWidth = Math.max(1, normalizedWidth - ASSISTANT_ANCHOR_WIDTH);
    const prose = new Markdown(content.text, 0, 0, markdownTheme, {
      color: (text) => chalk.hex(colors.text)(text),
    }).render(contentWidth);
    const assets = renderDeliveredAssets(content.assets, contentWidth, workspaceDir);
    return wrapSemanticMessageZone(
      anchorAssistantLines(
        prose.length > 0 && assets.length > 0 ? [...prose, '', ...assets] : [...prose, ...assets],
        normalizedWidth,
      ),
    );
  }

  if (cell.kind === 'review') {
    const running = cell.status === 'pending' || cell.status === 'running';
    const failed = cell.status === 'failed';
    const cancelled = cell.status === 'cancelled';
    const marker = failed
      ? chalk.hex(colors.error)('×')
      : cancelled
        ? chalk.hex(colors.warning)('○')
        : chalk.hex(running ? colors.accent : colors.success)(running ? '•' : '✓');
    const heading = chalk.bold.hex(
      failed ? colors.error : cancelled ? colors.warning : colors.text,
    )(sanitizeTerminalText(cell.title ?? 'Code review'));
    const lines = [...new Text(`${marker} ${heading}`, 2, 0).render(width)];
    if (cell.content.trim()) {
      lines.push(
        ...new Text(chalk.hex(colors.text)(sanitizeTerminalText(cell.content)), 4, 0).render(width),
      );
    }
    return wrapSemanticMessageZone(lines);
  }

  if (cell.kind === 'compaction') {
    const running = cell.status === 'pending' || cell.status === 'running';
    const failed = cell.status === 'failed';
    const label = chalk.bold.hex(failed ? colors.error : colors.muted)(
      cell.title ??
        (running
          ? 'Compacting context'
          : failed
            ? 'Context compaction failed'
            : 'Context compacted'),
    );
    const tokenDelta =
      cell.status === 'succeeded' &&
      isNonNegativeFinite(cell.tokensBefore) &&
      isNonNegativeFinite(cell.tokensAfter)
        ? chalk.hex(colors.muted)(
            ` · ${formatCompactTokenCount(cell.tokensBefore)} → ${formatCompactTokenCount(
              cell.tokensAfter,
            )} tokens`,
          )
        : '';
    return renderToolRow(`${label}${tokenDelta}`, width);
  }

  if (cell.kind === 'turn-duration') {
    const label = cell.status === 'cancelled' ? 'Interrupted after' : 'Completed in';
    const outputRate = isPositiveFinite(cell.outputTokensPerSecond)
      ? ` · ⚡ ${cell.outputTokensPerSecondEstimated === true ? '~' : ''}${formatTokensPerSecond(cell.outputTokensPerSecond)} tok/s`
      : '';
    const summary = chalk.hex(colors.muted)(
      `  ${label} ${formatTuiDuration((cell.durationMs ?? 0) / 1_000)}${outputRate}`,
    );
    return [truncateToWidth(summary, Math.max(0, width), chalk.hex(colors.muted)('…'))];
  }

  if (cell.kind === 'thinking') {
    // Internal reasoning is never surfaced in the transcript; while the model
    // thinks, the activity line below the composer reports "Thinking".
    return [];
  }

  if (cell.kind === 'todo') {
    return renderTodoCell(cell, width, connectedToNext);
  }

  if (cell.kind === 'tool') {
    const displayMode = resolveDisplayMode(cell);
    const detailPrefix = '    ';
    if (cell.status === 'failed') {
      // Compact stream: one red line with the cause. The full detail stays in
      // the detail view (detailed mode or an expanded cell).
      const lines = [renderFailedToolLine(cell, width)];
      if (displayMode === 'expanded') {
        if (cell.structuredPreview) {
          lines.push(
            ...renderTuiStructuredPreview(cell.structuredPreview, width, {
              prefix: '  ',
              maxBodyLines: 30,
            }),
          );
        }
        if (cell.detail?.trim()) {
          lines.push(...renderExecutionDetail(cell.detail, width, detailPrefix));
        }
      }
      return lines;
    }
    const { summary, evidence } = renderToolSummary(cell, width, detailPrefix, displayMode);
    const lines = renderToolRow(summary, width);
    pushToolDetailLines(
      lines,
      cell,
      width,
      '  ',
      detailPrefix,
      displayMode,
      evidence,
    );
    return lines;
  }

  if (cell.kind === 'delegation') {
    return renderDelegatedAgent(cell, width, connectedToNext);
  }

  if (cell.kind === 'agent-team' && cell.agentTeam) {
    return renderTuiAgentTeamSummary(cell.agentTeam, cell.status, width);
  }

  if (cell.kind === 'question') {
    if (cell.status !== 'resolved' && !cell.content.trim()) return [];
    return renderQuestionReceipt(cell, width);
  }

  if (cell.kind === 'permission') {
    return renderPermissionReceipt(cell, width);
  }

  if (cell.kind === 'inspection' && cell.inspection) {
    return renderTranscriptInspection(cell.inspection, width);
  }

  if (cell.kind === 'error') {
    const body = stripNoticeMark(sanitizeTerminalText(cell.content));
    return [...new Text(chalk.hex(colors.error)(`${NOTICE_MARK} × Error  ${body}`), 2, 0).render(width)];
  }

  if (cell.kind === 'warning') {
    const title = stripNoticeMark(sanitizeTerminalText(cell.title ?? 'Warning'));
    const body = stripNoticeMark(sanitizeTerminalText(cell.content));
    return [...new Text(chalk.hex(colors.warning)(`${NOTICE_MARK} ! ${title}  ${body}`), 2, 0).render(width)];
  }

  if (cell.kind === 'final-summary') {
    // Local notices (append's default kind) carry the mark too. Empty
    // notices render nothing; marked ones keep a single ∷ (idempotent —
    // a refresh across a re-render never stacks the mark).
    if (!cell.content.trim()) return [...new Text(cell.content, 2, 0).render(width)];
    const painted = chalk.hex(colors.success)(`${stripNoticeMark(sanitizeTerminalText(cell.content))}`);
    return prefixNoticeLines([...new Text(painted, 2, 0).render(width)]);
  }

  return [...new Text(cell.content, 2, 0).render(width)];
}

/**
 * Prepends `∷ ` to the first rendered line (the first line carrying visible
 * text, since a leading blank row is not a notice line). Lines that already
 * start with the mark are left untouched, so re-rendering never stacks it.
 */
function prefixNoticeLines(lines: readonly string[]): string[] {
  const firstTextIndex = lines.findIndex((line) => stripAnsi(line).trim() !== '');
  if (firstTextIndex === -1) return [...lines];
  const first = lines[firstTextIndex] ?? '';
  if (stripAnsi(first).trimStart().startsWith(NOTICE_MARK)) return [...lines];
  return lines.map((line, index) => {
    if (index !== firstTextIndex) return line;
    const indent = line.match(/^\s*/u)?.[0] ?? '';
    const rest = line.slice(indent.length);
    return rest.startsWith(NOTICE_MARK) ? line : `${indent}${NOTICE_MARK} ${rest}`;
  });
}

/**
 * Removes one leading `∷` mark (plus following spaces) from the start of the
 * value, so the render choke point can re-add exactly one mark and
 * already-marked content never double-prefixes.
 */
function stripNoticeMark(value: string): string {
  return value.replace(/^[ \t]*∷[ \t]*/u, '');
}

function anchorAssistantLines(lines: readonly string[], width: number): string[] {
  if (lines.length === 0 || width <= 0) return [];
  // Model messages often start with a blank line; anchoring it would leave an
  // empty bullet row above the text, so the marker goes on the first visible line.
  // Trailing blank lines are dropped too: model text routinely ends with
  // "\n\n", and a dangling blank row would visually separate the message from
  // the execution steps glued underneath it.
  let start = 0;
  while (start < lines.length && (lines[start] ?? '').trim() === '') start += 1;
  let end = lines.length;
  while (end > start && (lines[end - 1] ?? '').trim() === '') end -= 1;
  if (start >= end) return []; // nothing visible (e.g. pure "\n\n" while streaming)
  const anchored = lines.slice(start, end);
  const marker = chalk.hex(colors.text)(ASSISTANT_ANCHOR_MARKER);
  return anchored.map((line, index) => {
    const prefix =
      index === 0
        ? width === 1
          ? marker
          : `${marker} `
        : ' '.repeat(Math.min(ASSISTANT_ANCHOR_WIDTH, width));
    return truncateToWidth(`${prefix}${line}`, width, '');
  });
}

function wrapSemanticMessageZone(lines: string[]): string[] {
  if (lines.length === 0) return lines;
  const lastIndex = lines.length - 1;
  if (lastIndex === 0) {
    lines[0] = `${OSC133_ZONE_START}${OSC133_ZONE_END}${OSC133_ZONE_FINAL}${lines[0] ?? ''}`;
    return lines;
  }
  lines[0] = `${OSC133_ZONE_START}${lines[0] ?? ''}`;
  lines[lastIndex] = `${OSC133_ZONE_END}${OSC133_ZONE_FINAL}${lines[lastIndex] ?? ''}`;
  return lines;
}

function renderDelegatedAgent(
  cell: TranscriptCell,
  width: number,
  connectedToNext: boolean,
): string[] {
  // The state word carries the status (never color alone); color marks live
  // work (accent), success (muted green), and failure (red).
  const presentation =
    cell.status === 'running' || cell.status === 'pending'
      ? chalk.hex(colors.accent)('Running')
      : cell.status === 'succeeded'
        ? chalk.hex(colors.success)('Done')
        : cell.status === 'cancelled'
          ? chalk.hex(colors.muted)('Stopped')
          : chalk.hex(colors.error)('Failed');
  const agent = sanitizeDelegationLabel(cell.title, 'sub-agent');
  const task = sanitizeDelegationLabel(cell.content, 'Delegated task');
  const summary = `${chalk.hex(colors.text)(agent)} ${presentation}${task ? chalk.hex(
    colors.muted,
  )(` · ${task}`) : ''}`;
  const lines = renderToolRow(summary, width);
  if ((cell.status === 'failed' || cell.status === 'cancelled') && cell.detail?.trim()) {
    lines.push(...renderExecutionDetailPreview(cell.detail, width, '    ', 2));
  }
  return lines;
}

function sanitizeDelegationLabel(value: string | undefined, fallback: string): string {
  const sanitized = value?.replace(/[\r\n\t]+/gu, ' ').trim();
  return sanitized || fallback;
}

/** Prompts longer than this many lines fold to a single marker row. */
const USER_PROMPT_FOLD_LINES = 12;

/**
 * Render the user's own prompt as literal text inside the user band.
 * See `wrapLiteralUserText` for why prompts never go through Markdown.
 * Very long pasted prompts fold to one muted row; the full text stays in
 * the detail view and the model always receives the untruncated input.
 */
function renderUserIntent(
  content: string,
  width: number,
  detailed: boolean,
): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0) return [];
  const verticalPadding = renderUserBandLine('', normalizedWidth);
  const bodyWidth = Math.max(1, normalizedWidth - 4);
  const lineCount = content.split('\n').filter((line) => line.trim() !== '').length;
  if (!detailed && lineCount > USER_PROMPT_FOLD_LINES) {
    return [
      verticalPadding,
      renderUserBandLine(
        ` ${chalk.hex(colors.signal)('▸')} ${chalk.hex(colors.muted)(`Pasted prompt · ${lineCount} lines`)}`,
        normalizedWidth,
      ),
      verticalPadding,
    ];
  }
  const body = wrapLiteralUserText(content, bodyWidth);
  if (body.length === 0) {
    return [
      verticalPadding,
      renderUserBandLine(` ${chalk.bold.hex(colors.signal)('›')}`, normalizedWidth),
      verticalPadding,
    ];
  }
  return [
    verticalPadding,
    ...body.map((line, index) =>
      renderUserBandLine(
        `${index === 0 ? ` ${chalk.bold.hex(colors.signal)('› ')}` : '   '}${line}`,
        normalizedWidth,
      ),
    ),
    verticalPadding,
  ];
}

function renderUserMessage(cell: TranscriptCell, width: number, detailed: boolean): string[] {
  const attachments = renderUserAttachments(cell, width);
  const body = cell.content.trim() ? renderUserIntent(cell.content, width, detailed) : [];
  const rows =
    attachments.length > 0 && body.length > 0
      ? [...attachments, ' ', ...body]
      : [...attachments, ...body];
  // A cancelled user row (prompt restored to the composer on abort) stays in
  // the history with a muted marker, matching the cancelled-todo precedent.
  if (cell.status === 'cancelled') {
    return [chalk.hex(colors.muted)('× Cancelled'), ...rows];
  }
  return rows;
}

function renderPendingSteerMessage(cell: TranscriptCell, width: number): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0) return [];
  const presentation = pendingSteerPresentation(cell.status);
  const railIndent = ' '.repeat(Math.min(2, Math.max(0, normalizedWidth - 1)));
  const marker = chalk.hex(presentation.color)(presentation.marker);
  const label = chalk.bold.hex(presentation.color)(presentation.label);
  const heading = `${railIndent}${marker} ${label}`;
  const headingWidth = visibleWidth(heading);
  const contentWidth = Math.max(1, normalizedWidth - headingWidth - 3);
  // Steer text is user input, so it stays literal like the main prompt row.
  const body = cell.content.trim()
    ? wrapLiteralUserText(cell.content, contentWidth).map(trimTerminalLineEnd)
    : [];
  const attachments = (cell.attachments ?? []).map((attachment) => {
    const kind = transcriptAttachmentKind(attachment);
    return chalk.hex(colors.muted)(`${kind} · ${sanitizeTerminalText(attachment.fileName)}`);
  });
  const contentLines = [...attachments, ...body];
  if (contentLines.length === 0) {
    return [truncateToWidth(heading, normalizedWidth, '')];
  }

  const prefix = `${heading}${chalk.hex(colors.dim)(' · ')}`;
  const continuation = ' '.repeat(Math.min(normalizedWidth, visibleWidth(prefix)));
  return contentLines.map((line, index) =>
    truncateToWidth(
      `${index === 0 ? prefix : continuation}${line}`,
      normalizedWidth,
      chalk.hex(colors.muted)('…'),
    ),
  );
}

function pendingSteerPresentation(status: TranscriptCell['status']): {
  marker: '↳' | '×';
  label: string;
  color: string;
} {
  if (status === 'pending' || status === 'running') {
    return { marker: '↳', label: 'Next', color: colors.signal };
  }
  if (status === 'failed') {
    return { marker: '×', label: 'May not have applied', color: colors.error };
  }
  return { marker: '×', label: 'Not applied', color: colors.muted };
}

function trimTerminalLineEnd(line: string): string {
  const trimmedWidth = visibleWidth(stripAnsi(line).trimEnd());
  return truncateToWidth(line, trimmedWidth, '');
}

function renderUserAttachments(cell: TranscriptCell, width: number): string[] {
  const normalizedWidth = Math.max(0, Math.floor(width));
  if (normalizedWidth === 0 || !cell.attachments?.length) return [];
  return cell.attachments.flatMap((attachment) => {
    const kind = transcriptAttachmentKind(attachment);
    const name = sanitizeTerminalText(attachment.fileName) || 'attachment';
    const mime = sanitizeTerminalText(attachment.mimeType) || 'application/octet-stream';
    const size =
      attachment.sizeBytes === undefined ? '' : ` · ${formatAttachmentBytes(attachment.sizeBytes)}`;
    return [
      truncateToWidth(
        `${chalk.hex(colors.border)('┌')} ${chalk.bold.hex(colors.text)(kind)}  ${chalk.hex(colors.text)(name)}`,
        normalizedWidth,
        chalk.hex(colors.muted)('…'),
      ),
      truncateToWidth(
        `${chalk.hex(colors.border)('└')} ${chalk.hex(colors.muted)(`${mime}${size}`)}`,
        normalizedWidth,
        chalk.hex(colors.muted)('…'),
      ),
    ];
  });
}

function transcriptAttachmentKind(attachment: TranscriptAttachment): 'Image' | 'Video' | 'File' {
  if (attachment.type === 'image') return 'Image';
  if (attachment.mimeType.startsWith('video/')) return 'Video';
  return 'File';
}

function formatAttachmentBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${String(sizeBytes)} B`;
  if (sizeBytes < 1024 * 1024) return `${formatAttachmentUnit(sizeBytes / 1024)} KB`;
  if (sizeBytes < 1024 * 1024 * 1024) {
    return `${formatAttachmentUnit(sizeBytes / (1024 * 1024))} MB`;
  }
  return `${formatAttachmentUnit(sizeBytes / (1024 * 1024 * 1024))} GB`;
}

function formatAttachmentUnit(value: number): string {
  return value >= 10 || Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1);
}

function renderUserBandLine(content: string, width: number): string {
  const clipped = truncateToWidth(content, width, '');
  const padded = `${clipped}${' '.repeat(Math.max(0, width - visibleWidth(clipped)))}`;
  return chalk.bgHex(colors.userMessageBg)(padded);
}

/**
 * A calm tool-summary row: two-space indent, no bullet, no tree glyphs.
 * The row sits directly under the step it belongs to.
 */
function renderToolRow(content: string, width: number): string[] {
  return [truncateToWidth(`  ${content}`, Math.max(0, width), chalk.hex(colors.muted)('…'))];
}

/**
 * A failed tool call never folds into a summary: one red line with the
 * command (or action plus target) and the first line of the cause.
 */
function renderFailedToolLine(cell: TranscriptCell, width: number): string {
  const normalized = normalizeToolName(cell.title);
  const target = formatTuiToolSummary(cell.content);
  const definition = resolveTranscriptToolDefinition(normalized);
  const isShell =
    definition?.family === 'shell' || normalized === 'bash' || normalized === 'run';
  const action = formatToolAction(cell.title, 'failed', cell.content, cell.toolErrorCode);
  const label = isShell
    ? (target || action)
    : target
      ? `${action}${definition?.summaryStyle === 'dot' ? ` · ${target}` : ` (${target})`}`
      : action;
  const cause =
    failedCauseLine(cell.detail) ??
    (cell.toolErrorCode ? String(cell.toolErrorCode) : undefined) ??
    '';
  const content = chalk.hex(colors.error)(`✕ ${label}${cause ? ` · ${cause}` : ''}`);
  return truncateToWidth(`  ${content}`, Math.max(0, width), chalk.hex(colors.error)('…'));
}

const ERRORISH_LINE_PATTERN =
  /error|fail|exception|denied|enoent|cannot|refused|panic|traceback|unhandled|no such file|usage:|abort|not iterable/iu;

/**
 * The most informative line of a failed tool's output: the last line that
 * looks like an error message, falling back to the last visible line. Error
 * output conventionally ends with the message that matters.
 */
function failedCauseLine(detail?: string): string {
  const lines = (detail ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length === 0) return '';
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (ERRORISH_LINE_PATTERN.test(lines[index] ?? '')) return lines[index] ?? '';
  }
  return lines[lines.length - 1] ?? '';
}

/**
 * Fit a shell execution summary into the remaining row width.
 *
 * The trailing output count is the cheapest signal to keep intact, so the
 * command is trimmed first instead of letting the row truncation drop the
 * count off the end.
 */
function fitShellSummary(summary: string, width: number, usedWidth: number): string {
  const available = Math.max(0, width - usedWidth - TOOL_ROW_CONNECTOR_WIDTH - 2);
  if (available <= 0 || visibleWidth(summary) <= available) return summary;
  const index = shellOutputSummaryIndex(summary);
  if (index <= 0) return truncateToWidth(summary, available, '…');
  const command = summary.slice(0, index);
  const tail = summary.slice(index);
  const commandWidth = available - visibleWidth(tail);
  if (commandWidth < MIN_SHELL_COMMAND_WIDTH) return truncateToWidth(summary, available, '…');
  return `${truncateToWidth(command, commandWidth, '…')}${tail}`;
}

function styleShellSummary(
  summary: string,
  width: number,
  usedWidth: number,
  kind: 'description' | 'command' | 'background',
): string {
  const fitted = fitShellSummary(summary, width, usedWidth);
  if (kind === 'background') return chalk.hex(colors.muted)(fitted);
  const styleSubject = kind === 'command' ? highlightTuiShellCommand : chalk.hex(colors.text);

  const index = shellOutputSummaryIndex(fitted);
  if (index <= 0) return styleSubject(fitted);
  return `${styleSubject(fitted.slice(0, index))}${chalk.hex(colors.muted)(fitted.slice(index))}`;
}

function shellOutputSummaryIndex(summary: string): number {
  return / · (?:\d+ output lines?|no output)$/u.exec(summary)?.index ?? -1;
}

function renderExecutionDetail(detail: string, width: number, rawPrefix = '    '): string[] {
  const prefix = chalk.hex(colors.dim)(rawPrefix);
  const contentWidth = Math.max(1, width - visibleLength(rawPrefix));
  return new Text(chalk.hex(colors.muted)(sanitizeTerminalText(detail)), 0, 0)
    .render(contentWidth)
    .map((line) => truncateToWidth(`${prefix}${line}`, Math.max(0, width), ''));
}

function renderExecutionDetailPreview(
  detail: string,
  width: number,
  rawPrefix: string,
  maxLines: number,
  expandHint?: string,
  edge: 'head' | 'tail' = 'tail',
  sourceTruncated = false,
): string[] {
  const rendered = renderExecutionDetail(detail, width, rawPrefix);
  if (rendered.length <= maxLines && !sourceTruncated) return rendered;

  const omitted = rendered.length - maxLines;
  const prefix = chalk.hex(colors.dim)(rawPrefix);
  const direction = edge === 'head' ? 'more' : 'earlier';
  const omission = sourceTruncated
    ? `${direction} content`
    : `${omitted} ${direction} ${omitted === 1 ? 'line' : 'lines'}`;
  const hint = chalk.hex(colors.muted)(`… ${omission}${expandHint ? ` · ${expandHint}` : ''}`);
  const hintLine = truncateToWidth(
    `${prefix}${hint}`,
    Math.max(0, width),
    chalk.hex(colors.muted)('…'),
  );
  return edge === 'head'
    ? [...rendered.slice(0, maxLines), hintLine]
    : [hintLine, ...rendered.slice(-maxLines)];
}

function renderTodoCell(cell: TranscriptCell, width: number, connectedToNext: boolean): string[] {
  const items = cell.todoItems ?? [];
  const completed = items.filter((item) => item.status === 'completed').length;
  const cancelled = items.filter((item) => item.status === 'cancelled').length;
  const active = items.some((item) => item.status === 'in_progress');
  const pending = items.some((item) => item.status === 'pending');
  const marker = chalk.hex(active || pending ? colors.accent : colors.success)('•');
  const cancelledLabel = cancelled > 0 ? chalk.hex(colors.muted)(` · ${cancelled} cancelled`) : '';
  const header = `${marker} ${chalk.bold.hex(colors.text)(`Todo list ${completed}/${items.length}`)}${cancelledLabel}`;
  const lines = renderToolRow(header, width);
  const rail = '    ';

  for (const item of items) {
    const presentation = todoItemPresentation(item.status);
    const firstPrefix = `${rail}${presentation.marker} `;
    const nextPrefix = `${rail}  `;
    const contentWidth = Math.max(1, width - visibleLength(firstPrefix));
    const wrapped = new Text(presentation.text(item.content), 0, 0).render(contentWidth);
    wrapped.forEach((line, index) => {
      const prefix = chalk.hex(colors.dim)(index === 0 ? firstPrefix : nextPrefix);
      lines.push(truncateToWidth(`${prefix}${line}`, Math.max(0, width), ''));
    });
  }
  return lines;
}

function todoItemPresentation(status: NonNullable<TranscriptCell['todoItems']>[number]['status']): {
  marker: string;
  text: (content: string) => string;
} {
  if (status === 'completed') {
    return {
      marker: chalk.hex(colors.success)('✓'),
      text: (content) => chalk.hex(colors.muted).strikethrough(content),
    };
  }
  if (status === 'in_progress') {
    return {
      marker: chalk.hex(colors.accent)('●'),
      text: (content) => chalk.hex(colors.text)(content),
    };
  }
  if (status === 'cancelled') {
    return {
      marker: chalk.hex(colors.muted)('×'),
      text: (content) => chalk.hex(colors.muted).strikethrough(content),
    };
  }
  return {
    marker: chalk.hex(colors.muted)('○'),
    text: (content) => chalk.hex(colors.muted)(content),
  };
}

function previewLineLimit(cell: TranscriptCell): number {
  const definition = resolveTranscriptToolDefinition(cell.title);
  if (definition?.previewLines) {
    if (cell.status === 'failed') return definition.previewLines.failed;
    if (cell.status === 'succeeded') return definition.previewLines.completed;
    return definition.previewLines.running;
  }
  return cell.status === 'failed' ? 8 : 3;
}

function visibleLength(value: string): number {
  return Array.from(value).length;
}

/**
 * A permission decision is a system notice, not an event: one muted line
 * (red when denied), no marker glyph.
 */
function renderPermissionReceipt(cell: TranscriptCell, width: number): string[] {
  if (cell.status !== 'resolved') return [];
  const denied = cell.detail?.startsWith('Denied') ?? false;
  const color = denied ? colors.error : colors.muted;
  const title = cell.detail ?? `Resolved: ${cell.title ?? 'tool action'}`;
  return [
    truncateToWidth(
      chalk.hex(color)(`  ${title}`),
      Math.max(0, width),
      chalk.hex(colors.muted)('…'),
    ),
  ];
}

function renderQuestionReceipt(cell: TranscriptCell, width: number): string[] {
  const contentWidth = Math.max(1, width - 2);
  const detail = cell.detail
    ? new Text(chalk.hex(colors.muted)(cell.detail), 0, 0)
        .render(contentWidth)
        .map((line) => truncateToWidth(`  ${line}`, Math.max(0, width), ''))
    : [];

  // Plan Review surfaces the frozen plan as readable Markdown so the terminal's
  // native scrollback owns reading it; the decision panel below stays compact.
  if (cell.contentFormat === 'markdown') {
    const resolved = cell.status === 'resolved';
    const heading = truncateToWidth(
      `${chalk.bold.hex(colors.text)(cell.title ?? 'Plan Review')}`,
      Math.max(0, width),
      '',
    );
    const body = new Markdown(cell.content, 0, 0, markdownTheme, {
      color: (text) => chalk.hex(colors.text)(text),
    })
      .render(contentWidth)
      .map((line) => truncateToWidth(`  ${line}`, Math.max(0, width), ''));
    return [heading, ...body, ...detail];
  }

  const presentation =
    cell.status === 'resolved'
      ? { title: cell.title ?? 'Answers sent', color: colors.muted }
      : cell.status === 'pending'
        ? { title: 'Sending answers…', color: colors.accent }
        : { title: 'Answers so far', color: colors.muted };
  const heading = truncateToWidth(
    chalk.hex(presentation.color)(`  ${presentation.title}`),
    Math.max(0, width),
    '',
  );
  const content = new Text(chalk.hex(colors.text)(cell.content), 0, 0)
    .render(contentWidth)
    .map((line) => truncateToWidth(`  ${line}`, Math.max(0, width), ''));
  return [heading, ...content, ...detail];
}

export function resolveTuiDecisionColor(
  kind: 'permission' | 'question',
  resolved: boolean,
): string {
  if (resolved) return colors.success;
  return kind === 'permission' ? colors.warning : colors.signal;
}

function isConnectedExecution(cell: TranscriptCell, next: TranscriptCell | undefined): boolean {
  if (!next || !isExecutionCell(cell) || !isExecutionCell(next)) return false;
  if (cell.turnId && next.turnId) return cell.turnId === next.turnId;
  return !cell.turnId && !next.turnId;
}

function isExecutionCell(cell: TranscriptCell): boolean {
  return cell.kind === 'thinking' || cell.kind === 'todo' || cell.kind === 'tool';
}

function isSameExecutionTurn(left: TranscriptCell, right: TranscriptCell): boolean {
  if (left.turnId && right.turnId) return left.turnId === right.turnId;
  return !left.turnId && !right.turnId;
}

/** The first and last Tool Cells decide how a wave connects to its neighbors. */
function waveToolCell(unit: TranscriptRenderUnit, position: 'first' | 'last'): TranscriptCell | undefined {
  if (unit.kind !== 'execution-wave') return undefined;
  const tools = unit.cells.filter((cell) => cell.kind === 'tool');
  return position === 'first' ? tools[0] : tools[tools.length - 1];
}

function isConnectedRenderUnit(
  unit: TranscriptRenderUnit,
  next: TranscriptRenderUnit | undefined,
): boolean {
  if (!next) return false;
  const last =
    unit.kind === 'execution-wave' ? waveToolCell(unit, 'last') : unit.cell;
  const first =
    next.kind === 'execution-wave' ? waveToolCell(next, 'first') : next.cell;
  return Boolean(last && first && isConnectedExecution(last, first));
}

function firstUnitCell(unit: TranscriptRenderUnit): TranscriptCell | undefined {
  if (unit.kind === 'execution-wave') return waveToolCell(unit, 'first');
  return unit.cell;
}

/**
 * Units that belong to the block above them render without their own gap, so a
 * turn reads as one calm block: the execution steps an assistant message (or a
 * plan preamble) introduced hang directly under it, and the first reply sits
 * under the submitted prompt, whose block already carries bottom padding.
 */
function isGluedRenderUnit(unit: TranscriptRenderUnit, next: TranscriptRenderUnit): boolean {
  if (unit.kind !== 'cell') return false;
  const anchor = unit.cell;
  const first = firstUnitCell(next);
  if (!first) return false;
  // A preamble sits under the message it introduces and directly above the
  // execution steps it announces, so both hang without their own gap.
  if (anchor.kind === 'assistant-preamble') {
    return (first.kind === 'assistant' || isExecutionCell(first)) && isSameExecutionTurn(anchor, first);
  }
  // A submitted prompt already renders its own bottom padding; the reply hangs under it.
  if (anchor.kind === 'user') {
    if (first.kind === 'assistant') return true;
    // When a turn opens with execution instead of a preamble, the steps hang
    // under the prompt the same way the first reply does.
    return isExecutionCell(first) && isSameExecutionTurn(anchor, first);
  }
  return anchor.kind === 'assistant' && isExecutionCell(first) && isSameExecutionTurn(anchor, first);
}

function isPendingSteerUnit(unit: TranscriptRenderUnit): boolean {
  return unit.kind === 'cell' && unit.cell.userPresentation === 'pending-steer';
}

function capitalize(value: string): string {
  return value ? `${value[0]?.toUpperCase() ?? ''}${value.slice(1)}` : value;
}

function formatToolAction(
  title: string | undefined,
  status: TranscriptCell['status'],
  content?: string,
  toolErrorCode?: string,
): string {
  const normalized = normalizeToolName(title);
  const running = status === 'pending' || status === 'running';
  const definition = resolveTranscriptToolDefinition(normalized);
  if (definition) {
    if (definition.family === 'read' && isImageReadContent(content)) {
      if (status === 'failed') return 'Image read failed';
      return running ? 'Reading Image' : 'Read Image';
    }
    const action =
      status === 'failed'
        ? resolveTranscriptToolFailedAction(definition, toolErrorCode)
        : running
          ? definition.runningAction
          : definition.completedAction;
    const identity = formatTranscriptToolIdentity(normalized, definition);
    return identity ? `${action} ${identity}` : action;
  }
  return normalized.split('_').filter(Boolean).map(capitalize).join(' ');
}

const IMAGE_READ_EXTENSION = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/iu;

function isImageReadContent(content: string | undefined): boolean {
  if (!content) return false;
  let path = content.trim();
  if (path.startsWith('{')) {
    try {
      const input = JSON.parse(path) as { path?: unknown; file_path?: unknown };
      const candidate = input.path ?? input.file_path;
      if (typeof candidate !== 'string') return false;
      path = candidate;
    } catch {
      return false;
    }
  }
  return IMAGE_READ_EXTENSION.test(path.split(/[?#]/u, 1)[0] ?? '');
}

function formatBackgroundBashAction(status: TranscriptCell['status']): string {
  if (status === 'failed') return 'Background task failed';
  if (status === 'pending' || status === 'running') return 'Starting background task';
  return 'Started background task';
}

function styleToolAction(
  action: string,
  accentLabel: string | undefined,
  status: TranscriptCell['status'],
): string {
  if (status === 'failed') return chalk.bold.hex(colors.error)(action);
  if (!accentLabel) return chalk.bold.hex(colors.text)(action);
  const accentStart = action.indexOf(accentLabel);
  if (accentStart < 0) return chalk.bold.hex(colors.text)(action);
  const before = action.slice(0, accentStart);
  const after = action.slice(accentStart + accentLabel.length);
  return `${chalk.bold.hex(colors.text)(before)}${chalk.bold.hex(colors.signal)(accentLabel)}${chalk.bold.hex(colors.text)(after)}`;
}

function formatDuration(durationMs: number): string {
  const seconds = durationMs / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds - minutes * 60)}s`;
}

function isPositiveFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function formatCompactTokenCount(value: number): string {
  return new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumFractionDigits: 1,
  })
    .format(Math.round(value))
    .replace(/[KMBT]/g, (unit) => unit.toLowerCase());
}
