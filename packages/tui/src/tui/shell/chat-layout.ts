import {
  LAYOUT_NODE,
  ScrollView,
  type Terminal,
  type TuiMouseEvent,
  VStack,
} from '../engine/public.js';
import type { Component } from '../rendering/component.js';
import { stripAnsi, truncateToWidth } from '../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../theme/runtime.js';
import { formatTuiKeybinding } from './keybindings.js';
import { resolveTuiLayoutPolicy } from './layout-policy.js';
import type { TranscriptAnchor } from '../transcript/view.js';

const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

export type TuiSurface = 'welcome' | 'conversation';
export type TuiViewportPolicy = 'document' | 'fixed';

export interface TuiChatLayoutParts {
  surface: () => TuiSurface;
  welcome: Component;
  notice?: Component;
  transcript: Component;
  interaction: Component;
  activity: Component;
  goal?: Component;
  followUp: Component;
  tasks?: Component;
  composer: Component;
  status: Component;
  /** Number of transcript entries; lets the jump hint say how much arrived below. */
  entryCount?: () => number;
}

interface HeightAwareComponent extends Component {
  renderViewport(width: number, height: number): string[];
}

interface ActiveAwareComponent extends Component {
  isActive(): boolean;
}

/** A transcript whose leading rows can be marked final for native scrollback. */
interface StableRowsAwareComponent extends Component {
  getStableRowCount(): number;
  /** Whether leading final rows were dropped; the welcome above them is then gone too. */
  isTrimmed?(): boolean;
  takeDiscardedRows?(): number;
}

/** A welcome that renders a static banner and a separate live notice above a conversation. */
interface PreludeAwareComponent extends Component {
  renderPrelude(width: number): string[];
  renderPreludeNotice(width: number): string[];
}

function isAnchored(
  component: Component,
): component is Component & {
  anchorAt(row: number): TranscriptAnchor | undefined;
  rowOf(anchor: TranscriptAnchor): number | undefined;
} {
  return 'anchorAt' in component && typeof component.anchorAt === 'function';
}

function isToolRowToggle(
  component: Component,
): component is Component & { toggleRow(row: number): 'opened' | 'closed' | undefined } {
  return 'toggleRow' in component && typeof component.toggleRow === 'function';
}

interface MouseAwareComponent extends Component {
  handleMouse(event: TuiMouseEvent): boolean;
}

export class TuiChatLayout implements Component {
  private viewportLayoutKey: string | undefined;
  /** Rows above the transcript in the latest regular conversation frame. */
  private documentPreludeRows = 0;
  private discardedRows = 0;

  takeDiscardedRows(): number {
    const rows = this.discardedRows;
    this.discardedRows = 0;
    return rows;
  }

  getViewportLayoutKey(): string | undefined {
    return this.viewportLayoutKey;
  }
  readonly fullscreenLayoutRoot: Component;
  private readonly fullscreenBodyViewport: ScrollView;
  /**
   * The footer of the frame being drawn. The layout measures the footer at the
   * full width before it draws the body in the narrower scroll viewport, so the
   * footer must never render the transcript: two widths per frame would evict
   * each other's cached rows and re-wrap the whole conversation every time.
   */
  private fullscreenFooterFrame:
    | { readonly width: number; readonly frame: FullscreenFooterFrame }
    | undefined;
  private fullscreenBodyRows: FullscreenBodyRows | undefined;
  /** Entry count when the reader scrolled away from the newest output. */
  private entriesAtDetach: number | undefined;
  private fullscreenBodyMouseTarget: Component | undefined;
  private fullscreenBodyHorizontalPadding = 0;
  private fullscreenBodyMouseRange: ChatFrameRange | undefined;

  constructor(
    private readonly terminal: Terminal,
    private readonly parts: TuiChatLayoutParts,
    private readonly viewport: () => TuiViewportPolicy = () => 'document',
  ) {
    const body: MouseAwareComponent = {
      render: (width) => this.renderFullscreenBody(width),
      handleMouse: (event) =>
        this.handleFullscreenBodyMouse(event) || this.handleToolRowClick(event),
      invalidate: () => {
        this.fullscreenBodyRows = undefined;
        this.fullscreenBodyMouseTarget = undefined;
        this.fullscreenBodyMouseRange = undefined;
      },
    };
    const jumpSection: MouseAwareComponent = {
      ...this.createFullscreenFooterSection(0),
      handleMouse: (event) => {
        if (event.action !== 'press' || event.button !== 'primary') return false;
        this.forceFollowBottom();
        return true;
      },
    };
    const goalSection = this.createFullscreenFooterSection(1);
    const followUpSection = this.createFullscreenFooterSection(2);
    const tasksSection = this.createFullscreenFooterSection(3);
    const activitySection = this.createFullscreenFooterSection(4);
    const composerSection: MouseAwareComponent = {
      ...this.createFullscreenFooterSection(5),
      handleMouse: (event) => {
        const composer = this.parts.composer;
        const drawn = this.fullscreenFooterFrame;
        if (!drawn || !isMouseAwareComponent(composer)) return false;
        const { horizontalPadding } = resolveChatFrame(drawn.width, this.terminal.rows);
        return composer.handleMouse({ ...event, x: event.x - horizontalPadding });
      },
    };
    const statusSection = this.createFullscreenFooterSection(6);
    const footerLayout = new VStack([
      {
        component: jumpSection,
        basis: 'auto',
        // An empty status block still claims its minimum row; the hint must not pay for it.
        shrink: 0,
        minSize: 0,
      },
      {
        component: goalSection,
        basis: 'auto',
        shrink: 1,
        minSize: 0,
      },
      {
        component: followUpSection,
        basis: 'auto',
        shrink: 1,
        minSize: 0,
      },
      {
        component: tasksSection,
        basis: 'auto',
        shrink: 1,
        minSize: 0,
      },
      {
        component: activitySection,
        basis: 'auto',
        shrink: 1,
        minSize: 0,
      },
      {
        component: composerSection,
        basis: 'auto',
        shrink: 1,
        minSize: isActiveAwareComponent(this.parts.interaction) ? 1 : 0,
        visible: () => !this.isActiveInteraction(),
      },
      {
        component: statusSection,
        basis: 'auto',
        shrink: 1,
        minSize: 1,
      },
    ]);
    const footer = {
      render: (width: number) => this.renderFullscreenFooter(width),
      invalidate: () => {
        this.fullscreenFooterFrame = undefined;
      },
      [LAYOUT_NODE]: () => footerLayout[LAYOUT_NODE](),
    };
    this.fullscreenBodyViewport = new ScrollView(body, {
      follow: 'end',
      primary: true,
      overscroll: 'contain',
      scrollbar: 'always',
      scrollbarGutter: 3,
    });
    this.fullscreenLayoutRoot = new VStack([
      {
        component: this.fullscreenBodyViewport,
        basis: 0,
        grow: 1,
        shrink: 1,
        minSize: 1,
      },
      { component: footer, basis: 'auto', shrink: 1, minSize: 1 },
    ]);
  }

  followBottom(): void {
    if (this.fullscreenBodyViewport.isFollowingEnd) {
      this.fullscreenBodyViewport.scrollToEnd();
    }
  }

  forceFollowBottom(): void {
    this.fullscreenBodyViewport.scrollToEnd();
  }

  invalidate(): void {
    this.parts.welcome.invalidate();
    this.parts.notice?.invalidate();
    this.parts.transcript.invalidate();
    this.parts.interaction.invalidate();
    this.parts.activity.invalidate();
    this.parts.goal?.invalidate();
    this.parts.followUp.invalidate();
    this.parts.tasks?.invalidate();
    this.parts.composer.invalidate();
    this.parts.status.invalidate();
    this.fullscreenFooterFrame = undefined;
    this.fullscreenBodyRows = undefined;
    this.fullscreenBodyMouseTarget = undefined;
    this.fullscreenBodyMouseRange = undefined;
  }

  getSurface(): TuiSurface {
    return this.parts.surface();
  }

  render(width: number): string[] {
    const frame = resolveChatFrame(width, this.terminal.rows);
    const surface = this.getSurface();
    const renderPart = (component: Component): readonly string[] =>
      insetLines(component.render(frame.contentWidth), frame.horizontalPadding);
    // Match Pi's editorContainer replacement: the mounted selector owns visibility even when a
    // transition frame is empty; rendered row count is only a fallback for legacy components.
    const interactionMounted = isActiveAwareComponent(this.parts.interaction)
      ? this.parts.interaction.isActive()
      : undefined;
    const viewportInteractionActive =
      isHeightAwareComponent(this.parts.interaction) && interactionMounted === true;
    const fullInteraction =
      interactionMounted === false || viewportInteractionActive
        ? []
        : renderPart(this.parts.interaction);
    const interactionActive = interactionMounted ?? fullInteraction.length > 0;
    const activity = renderPart(this.parts.activity);
    const composer = interactionActive ? [] : renderPart(this.parts.composer);
    const followUp = interactionActive ? [] : renderPart(this.parts.followUp);
    const goal = !interactionActive && this.parts.goal ? renderPart(this.parts.goal) : [];
    const notice = surface === 'welcome' && this.parts.notice ? renderPart(this.parts.notice) : [];
    const status = this.renderStatus(
      frame,
      activity.length +
        composer.length +
        followUp.length +
        goal.length +
        notice.length +
        (interactionActive
          ? Math.max(
              'fullscreenViewport' in this.parts.interaction &&
                this.parts.interaction.fullscreenViewport === true
                ? 4
                : 1,
              fullInteraction.length,
            )
          : 0) +
        2,
    );
    const interaction =
      interactionActive && isHeightAwareComponent(this.parts.interaction)
        ? insetLines(
            this.parts.interaction.renderViewport(
              frame.contentWidth,
              Math.max(
                1,
                (this.terminal.rows || 24) -
                  activity.length -
                  status.length -
                  (surface === 'conversation' ? 2 : 0),
              ),
            ),
            frame.horizontalPadding,
          )
        : fullInteraction;
    const tasks = interactionActive
      ? []
      : this.renderTasks(
          frame,
          goal.length + followUp.length + activity.length + composer.length + status.length,
          surface === 'conversation' ? 2 : Math.max(1, notice.length + 1),
        );
    // Activity/transcript updates may preserve host scrolling. Every transient
    // section participates here so new controls cannot silently leave blank rows.
    const viewportLayout = [
      surface, interactionActive, interaction.length, composer.length, followUp.length,
      goal.length, notice.length, tasks.length, status.length,
    ];
    if (surface === 'welcome') {
      if (interactionActive) {
        this.viewportLayoutKey = JSON.stringify([...viewportLayout, 0]);
        return this.fitDocumentFrame(
          this.viewport() === 'fixed'
            ? [interaction, activity, composer, status]
            : [interaction, goal, followUp, tasks, activity, composer, status],
        );
      }
      const tailEntries = [
        ...(notice.length > 0 ? [notice] : []),
        goal,
        followUp,
        tasks,
        activity,
        composer,
        status,
      ];
      const tailRows = tailEntries.reduce((total, lines) => total + lines.length, 0);
      const availableWelcomeRows = Math.max(1, this.terminal.rows - tailRows);
      const welcome =
        this.viewport() === 'fixed' && isHeightAwareComponent(this.parts.welcome)
          ? insetLines(
              this.parts.welcome.renderViewport(frame.contentWidth, availableWelcomeRows),
              frame.horizontalPadding,
            )
          : renderPart(this.parts.welcome);
      this.viewportLayoutKey = JSON.stringify([...viewportLayout, welcome.length]);
      return this.fitDocumentFrame([welcome, ...tailEntries]);
    }

    if (this.viewport() === 'document') {
      return this.renderDocumentConversation(frame, viewportLayout, [
        interaction,
        goal,
        followUp,
        tasks,
        activity,
        composer,
        status,
      ]);
    }
    const footerEntries =
      interactionActive && this.viewport() === 'fixed'
        ? [interaction, activity, composer, status]
        : [
            interaction,
            goal,
            followUp,
            tasks,
            // The activity line carries the composer's draft label while a run is live, so it sits
            // directly above the editor it describes rather than above the waiting list.
            activity,
            composer,
            status,
          ];
    const transcript = renderPart(this.parts.transcript);
    const welcome = renderPart(this.parts.welcome);
    this.viewportLayoutKey = JSON.stringify([...viewportLayout, welcome.length]);
    const prelude = joinWelcomeAndTranscript(welcome, transcript);
    const bodyEntries = [prelude, transcript.length > 0 ? [''] : []];
    return this.fitDocumentFrame([...bodyEntries, ...footerEntries]);
  }

  /**
   * Regular mode writes rows that scroll off the screen into native terminal
   * scrollback, which cannot be edited afterward. Only final rows may get there:
   * the static welcome banner and transcript rows that later updates cannot
   * change. Rows that may still change stay within the screen above the footer;
   * when they do not fit, the screen shows their latest rows and a one-line
   * notice, and the hidden rows enter history once they are final.
   */
  private renderDocumentConversation(
    frame: ChatFrameLayout,
    viewportLayout: readonly unknown[],
    footerSections: readonly (readonly string[])[],
  ): string[] {
    const insetPart = (lines: readonly string[]) => insetLines(lines, frame.horizontalPadding);
    const welcomePart = this.parts.welcome;
    const welcome = isPreludeAwareComponent(welcomePart)
      ? insetPart(welcomePart.renderPrelude(frame.contentWidth))
      : insetPart(welcomePart.render(frame.contentWidth));
    const accountNotice = isPreludeAwareComponent(welcomePart)
      ? insetPart(welcomePart.renderPreludeNotice(frame.contentWidth))
      : [];
    const transcriptPart = this.parts.transcript;
    const transcript = insetPart(transcriptPart.render(frame.contentWidth));
    const stableAware = isStableRowsAwareComponent(transcriptPart);
    const transcriptFinalRows = stableAware
      ? Math.max(0, Math.min(transcript.length, transcriptPart.getStableRowCount()))
      : transcript.length;
    // Once the transcript drops final rows, the banner above them is long in history.
    const trimmed = stableAware && transcriptPart.isTrimmed?.() === true;
    const transcriptDiscarded = stableAware ? (transcriptPart.takeDiscardedRows?.() ?? 0) : 0;
    if (transcriptDiscarded > 0) {
      this.discardedRows += transcriptDiscarded + (trimmed ? this.documentPreludeRows : 0);
    }
    const shownWelcome = trimmed ? [] : welcome;
    this.viewportLayoutKey = JSON.stringify([
      ...viewportLayout,
      shownWelcome.length,
      accountNotice.length,
    ]);
    const prelude = joinWelcomeAndTranscript(shownWelcome, transcript);
    this.documentPreludeRows = prelude.length - transcript.length;
    const body = [...prelude, ...(transcript.length > 0 ? [''] : [])];
    const finalRows = prelude.length - transcript.length + transcriptFinalRows;
    const [interaction = [], ...afterInteraction] = footerSections;
    const footer = [...interaction, ...accountNotice, ...afterInteraction.flat()];
    const liveBudget = Math.max(0, (this.terminal.rows || 24) - footer.length);
    let live = body.slice(finalRows);
    if (live.length > liveBudget) {
      const shown = Math.max(0, liveBudget - 1);
      const hidden = live.length - shown;
      live = [
        ...(liveBudget > 0
          ? insetPart([renderHeldRowsNotice(hidden, frame.contentWidth, this.heldRowsHint())])
          : []),
        ...live.slice(live.length - shown),
      ];
    }
    return [...body.slice(0, finalRows), ...live, ...footer];
  }

  private heldRowsHint(): string | undefined {
    const interaction = this.parts.interaction;
    return 'heldRowsHint' in interaction && typeof interaction.heldRowsHint === 'function'
      ? (interaction.heldRowsHint() as string | undefined)
      : undefined;
  }

  private renderFullscreenBody(width: number): string[] {
    const frame = this.composeFullscreenBody(width);
    this.fullscreenBodyMouseTarget = frame.bodyMouseTarget;
    this.fullscreenBodyHorizontalPadding = frame.horizontalPadding;
    this.fullscreenBodyMouseRange = frame.bodyMouseRange;
    return [...frame.body];
  }

  private handleFullscreenBodyMouse(event: TuiMouseEvent): boolean {
    const target = this.fullscreenBodyMouseTarget;
    const range = this.fullscreenBodyMouseRange;
    if (!target || !range || !isMouseAwareComponent(target)) return false;
    if (event.y < range.start || event.y >= range.end) return false;
    return target.handleMouse({
      ...event,
      x: Math.max(0, event.x - this.fullscreenBodyHorizontalPadding),
      y: event.y - range.start,
    });
  }

  /** Row a primary press landed on; a drag makes it a text selection instead. */
  private pressedRow: number | undefined;
  private followedBeforeOpen = false;

  /**
   * A click on a tool row opens or closes it. It always returns false: the
   * renderer's selection has to see the same press and release.
   */
  private handleToolRowClick(event: TuiMouseEvent): boolean {
    if (event.action !== 'release') {
      this.pressedRow =
        event.action === 'press' && event.button === 'primary' ? event.y : undefined;
      return false;
    }
    const row = this.pressedRow;
    this.pressedRow = undefined;
    const drawn = this.fullscreenBodyRows;
    const transcript = this.parts.transcript;
    if (row === undefined || row !== event.y || !drawn || !isToolRowToggle(transcript)) {
      return false;
    }
    const viewport = this.fullscreenBodyViewport;
    const following = viewport.isFollowingEnd;
    const done = transcript.toggleRow(row - (drawn.lines.length - drawn.transcript.length));
    if (done === 'opened') {
      // Hold the clicked row in place instead of following the end past it.
      this.followedBeforeOpen = following;
      viewport.scrollTo(viewport.scrollTop, { disableFollow: true });
    } else if (done === 'closed' && this.followedBeforeOpen) {
      viewport.scrollToEnd();
    }
    return false;
  }

  private createFullscreenFooterSection(index: number): Component {
    return {
      render: (width) => {
        const frame =
          this.fullscreenFooterFrame?.width === width
            ? this.fullscreenFooterFrame.frame
            : this.composeFullscreenFooter(width);
        return [...(frame.sections[index] ?? [])];
      },
      invalidate: () => {
        this.fullscreenFooterFrame = undefined;
      },
    };
  }

  private renderFullscreenFooter(width: number): string[] {
    return this.composeFullscreenFooter(width).sections.flatMap((section) => section);
  }

  private isActiveInteraction(): boolean {
    return isActiveAwareComponent(this.parts.interaction) && this.parts.interaction.isActive();
  }

  private viewportInteraction(): HeightAwareComponent | undefined {
    const interaction = this.parts.interaction;
    return isHeightAwareComponent(interaction) &&
      'fullscreenViewport' in interaction &&
      interaction.fullscreenViewport === true
      ? interaction
      : undefined;
  }

  private insetPart(frame: ChatFrameLayout, component: Component): string[] {
    return [...insetLines(component.render(frame.contentWidth), frame.horizontalPadding)];
  }

  private composeFullscreenFooter(width: number): FullscreenFooterFrame {
    const frame = resolveChatFrame(width, this.terminal.rows);
    const surface = this.getSurface();
    const activity = this.insetPart(frame, this.parts.activity);
    const interactionMounted = isActiveAwareComponent(this.parts.interaction)
      ? this.parts.interaction.isActive()
      : undefined;
    const viewportInteraction = this.viewportInteraction();
    const fullInteraction =
      interactionMounted === false || viewportInteraction
        ? []
        : this.insetPart(frame, this.parts.interaction);
    const interactionActive = interactionMounted ?? fullInteraction.length > 0;
    if (interactionActive) {
      const status = this.renderStatus(
        frame,
        // Keep search, selection, preview/error and actions ahead of custom status blocks.
        activity.length + (viewportInteraction ? 4 : Math.max(1, fullInteraction.length)),
      );
      return this.rememberFooter(width, {
        sections: [this.jumpHint(frame), [], [], [], activity, [], status],
        interactionActive,
        notice: [],
      });
    }

    const goal = this.parts.goal ? this.insetPart(frame, this.parts.goal) : [];
    const followUp = this.insetPart(frame, this.parts.followUp);
    const composer = this.insetPart(frame, this.parts.composer);
    const notice =
      surface === 'welcome' && this.parts.notice ? this.insetPart(frame, this.parts.notice) : [];
    const status = this.renderStatus(
      frame,
      goal.length + followUp.length + activity.length + composer.length + notice.length + 1,
    );
    const tasks = this.renderTasks(
      frame,
      goal.length + followUp.length + activity.length + composer.length + status.length,
      surface === 'conversation' ? 1 : Math.max(1, notice.length + 1),
    );
    const jump = surface === 'conversation' ? this.jumpHint(frame) : [];
    return this.rememberFooter(width, {
      sections: [jump, goal, followUp, tasks, activity, composer, status],
      interactionActive,
      notice,
    });
  }

  /**
   * One row above the footer while the reader is scrolled up. New output never
   * moves what they are reading; this says that there is more below.
   */
  private jumpHint(frame: ChatFrameLayout): string[] {
    const viewport = this.fullscreenBodyViewport;
    // A conversation that fits the screen has nothing below to jump to.
    const fits = (this.fullscreenBodyRows?.lines.length ?? 0) < viewport.viewportHeight;
    if (viewport.isFollowingEnd || fits) {
      this.entriesAtDetach = undefined;
      return [];
    }
    const entries = this.parts.entryCount?.() ?? 0;
    this.entriesAtDetach = Math.min(this.entriesAtDetach ?? entries, entries);
    const fresh = entries - this.entriesAtDetach;
    const key = formatTuiKeybinding('tui.altScreen.bottom');
    const label = fresh > 0 ? `↓ ${fresh} new · jump to end` : '↓ Jump to end';
    const text = truncateToWidth(`${label} (click or ${key})`, frame.contentWidth, '…');
    const paint = chalk.hex(fresh > 0 ? colors.text : colors.muted);
    return [...insetLines([paint(text)], frame.horizontalPadding)];
  }

  private rememberFooter(width: number, frame: FullscreenFooterFrame): FullscreenFooterFrame {
    this.fullscreenFooterFrame = { width, frame };
    return frame;
  }

  private composeFullscreenBody(width: number): FullscreenBodyFrame {
    const footer = this.fullscreenFooterFrame?.frame ?? this.composeFullscreenFooter(width);
    const frame = resolveChatFrame(width, this.terminal.rows);
    const terminalRows = this.terminal.rows || 24;
    const footerRows = footer.sections.reduce((rows, section) => rows + section.length, 0);
    const { horizontalPadding } = frame;

    if (footer.interactionActive) {
      const viewportInteraction = this.viewportInteraction();
      const interaction = viewportInteraction
        ? insetLines(
            viewportInteraction.renderViewport(
              frame.contentWidth,
              Math.max(1, terminalRows - footerRows),
            ),
            horizontalPadding,
          )
        : this.insetPart(frame, this.parts.interaction);
      const { lines, transcriptRows } = this.conversationRows(frame);
      const spacer = transcriptRows > 0 && interaction.length > 0 ? [''] : [];
      const start = lines.length + spacer.length;
      return {
        body: lines.concat(spacer, interaction),
        bodyMouseTarget: this.parts.interaction,
        bodyMouseRange: { start, end: start + interaction.length },
        horizontalPadding,
      };
    }

    if (this.getSurface() === 'welcome') {
      const welcome = isHeightAwareComponent(this.parts.welcome)
        ? insetLines(
            this.parts.welcome.renderViewport(
              frame.contentWidth,
              Math.max(1, terminalRows - footerRows),
            ),
            horizontalPadding,
          )
        : this.insetPart(frame, this.parts.welcome);
      return { body: welcome.concat(footer.notice), horizontalPadding };
    }

    const { lines, transcriptRows } = this.conversationRows(frame);
    return { body: transcriptRows > 0 ? lines.concat('') : lines, horizontalPadding };
  }

  /**
   * Welcome and transcript rows. A keypress or a spinner tick leaves both
   * unchanged, so the long array is only rebuilt when one of them differs.
   */
  private conversationRows(frame: ChatFrameLayout): {
    readonly lines: readonly string[];
    readonly transcriptRows: number;
  } {
    const welcome = this.insetPart(frame, this.parts.welcome);
    const reading = this.readingAnchor(frame.contentWidth);
    const transcript = this.parts.transcript.render(frame.contentWidth);
    const previous = this.fullscreenBodyRows;
    if (
      previous?.transcript === transcript &&
      previous.padding === frame.horizontalPadding &&
      previous.welcome.length === welcome.length &&
      previous.welcome.every((line, index) => line === welcome[index])
    ) {
      return { lines: previous.lines, transcriptRows: transcript.length };
    }
    const lines = joinWelcomeAndTranscript(
      welcome,
      insetLines(transcript, frame.horizontalPadding),
    );
    const start = lines.length - transcript.length;
    this.drawnGeometry = { width: frame.contentWidth, start };
    if (reading !== undefined && isAnchored(this.parts.transcript)) {
      const row = this.parts.transcript.rowOf(reading);
      if (row !== undefined) this.fullscreenBodyViewport.anchorTo(start + row);
    }
    this.fullscreenBodyRows = {
      transcript,
      welcome,
      padding: frame.horizontalPadding,
      lines,
    };
    return { lines, transcriptRows: transcript.length };
  }

  /** Width and first transcript row of the last drawn conversation. Survives invalidation. */
  private drawnGeometry: { width: number; start: number } | undefined;

  /**
   * What a scrolled-up reader has at the top, taken before a change of width
   * re-wraps everything above it and moves the text out from under them.
   */
  private readingAnchor(width: number): TranscriptAnchor | undefined {
    const drawn = this.drawnGeometry;
    const viewport = this.fullscreenBodyViewport;
    if (!drawn || drawn.width === width || viewport.isFollowingEnd) return undefined;
    if (!isAnchored(this.parts.transcript)) return undefined;
    return this.parts.transcript.anchorAt(viewport.scrollTop - drawn.start);
  }

  private renderStatus(frame: ChatFrameLayout, reservedRows: number): string[] {
    const status = this.parts.status;
    const lines = isHeightAwareComponent(status)
      ? status.renderViewport(
          frame.contentWidth,
          Math.max(0, (this.terminal.rows || 24) - reservedRows),
        )
      : status.render(frame.contentWidth);
    return [...insetLines(lines, frame.horizontalPadding)];
  }

  private renderTasks(
    frame: ChatFrameLayout,
    reservedRows: number,
    minimumBodyRows: number,
  ): string[] {
    const tasks = this.parts.tasks;
    if (!tasks) return [];
    const lines =
      this.viewport() === 'fixed' && isHeightAwareComponent(tasks)
        ? tasks.renderViewport(
            frame.contentWidth,
            Math.max(0, (this.terminal.rows || 24) - reservedRows - minimumBodyRows),
          )
        : tasks.render(frame.contentWidth);
    return [...insetLines(lines, frame.horizontalPadding)];
  }

  private fitDocumentFrame(entries: readonly (readonly string[])[]): string[] {
    const lines = entries.flatMap((sectionLines) => sectionLines);
    const maxRows =
      this.viewport() === 'fixed'
        ? Math.max(1, this.terminal.rows || 24)
        : Number.POSITIVE_INFINITY;
    const trimmedRows = Math.max(0, lines.length - maxRows);
    return trimmedRows > 0 ? lines.slice(trimmedRows) : lines;
  }
}

interface ChatFrameRange {
  readonly start: number;
  readonly end: number;
}

interface FullscreenFooterFrame {
  /** jump hint, goal, follow-up, tasks, activity, composer, status */
  readonly sections: readonly (readonly string[])[];
  readonly interactionActive: boolean;
  /** Welcome-surface notice; it is drawn in the body but reserves footer space. */
  readonly notice: readonly string[];
}

interface FullscreenBodyRows {
  readonly transcript: readonly string[];
  readonly welcome: readonly string[];
  readonly padding: number;
  readonly lines: readonly string[];
}

interface FullscreenBodyFrame {
  readonly body: readonly string[];
  readonly bodyMouseTarget?: Component;
  readonly bodyMouseRange?: ChatFrameRange;
  readonly horizontalPadding: number;
}

interface ChatFrameLayout {
  readonly contentWidth: number;
  readonly horizontalPadding: number;
}

function isHeightAwareComponent(component: Component): component is HeightAwareComponent {
  return 'renderViewport' in component && typeof component.renderViewport === 'function';
}

function isActiveAwareComponent(component: Component): component is ActiveAwareComponent {
  return 'isActive' in component && typeof component.isActive === 'function';
}

function isMouseAwareComponent(component: Component): component is MouseAwareComponent {
  return 'handleMouse' in component && typeof component.handleMouse === 'function';
}

function joinWelcomeAndTranscript(
  welcome: readonly string[],
  transcript: readonly string[],
): string[] {
  if (welcome.length === 0) return [...transcript];
  if (transcript.length === 0) return [...welcome];

  const compactWelcome = [...welcome];
  while (compactWelcome.length > 0 && isVisuallyBlank(compactWelcome.at(-1) ?? '')) {
    compactWelcome.pop();
  }
  return [...compactWelcome, ...(isVisuallyBlank(transcript[0] ?? '') ? [] : ['']), ...transcript];
}

function renderHeldRowsNotice(hiddenRows: number, width: number, hint?: string): string {
  const noun = hiddenRows === 1 ? 'line' : 'lines';
  // Singular form is exactly 37 columns. A ~21-column pane then fails the
  // regular-mode differential redraw guard (37 > 21) and stops the TUI.
  // The current interaction may name a way to read the held rows instead.
  return truncateToWidth(
    chalk.hex(colors.muted)(`↑ ${hiddenRows} more ${noun} above · ${hint ?? 'still updating'}`),
    Math.max(0, width),
    '…',
  );
}

function isStableRowsAwareComponent(
  component: Component,
): component is StableRowsAwareComponent {
  return 'getStableRowCount' in component && typeof component.getStableRowCount === 'function';
}

function isPreludeAwareComponent(component: Component): component is PreludeAwareComponent {
  return (
    'renderPrelude' in component &&
    typeof component.renderPrelude === 'function' &&
    'renderPreludeNotice' in component &&
    typeof component.renderPreludeNotice === 'function'
  );
}

function isVisuallyBlank(line: string): boolean {
  return stripAnsi(line).trim().length === 0;
}

function resolveChatFrame(width: number, rows: number): ChatFrameLayout {
  const policy = resolveTuiLayoutPolicy(width, rows || 24);
  const horizontalPadding = Math.min(
    policy.horizontalPadding,
    Math.max(0, Math.floor((policy.columns - 1) / 2)),
  );
  return {
    contentWidth: Math.max(1, policy.columns - horizontalPadding * 2),
    horizontalPadding,
  };
}

function insetLines(lines: readonly string[], horizontalPadding: number): readonly string[] {
  if (horizontalPadding === 0) return lines;
  const prefix = ' '.repeat(horizontalPadding);
  return lines.map((line) => {
    if (line.length === 0) return line;
    const semanticPrefix = line.match(OSC133_ZONE_PREFIX)?.[0];
    return semanticPrefix
      ? `${semanticPrefix}${prefix}${line.slice(semanticPrefix.length)}`
      : `${prefix}${line}`;
  });
}
