import { afterEach, describe, expect, it, vi } from "vitest";
import { TuiMainScreen } from "../../src/tui/engine/public.js";
import {
  renderLiveAgentArea,
  type LiveAgentRowModel,
} from "../../src/tui/agent-team/live-agent-area.js";
import { TuiTaskPanel } from "../../src/tui/shell/task-panel.js";
import { TuiActivityLine } from "../../src/tui/shell/activity-line.js";
import { stripAnsi } from "../../src/tui/rendering/text.js";
import { VirtualTerminal } from "../pi-084-upstream/virtual-terminal.js";

// The differential renderer moves the cursor by logical rows, so one rendered
// string may never occupy two physical rows. Any line string that contains a
// carriage return or a line feed desyncs every subsequent frame: the terminal
// wraps, the tracked cursor row drifts, and blocks stack on top of each other.

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function expectPhysicalRows(rows: readonly string[]): void {
  for (const rendered of rows) {
    expect(rendered).not.toContain("\n");
    expect(rendered).not.toContain("\r");
  }
}

/** The terminal viewport must mirror the rendered lines, physical row for physical row. */
function expectViewportMatches(
  tui: TuiMainScreen,
  terminal: VirtualTerminal,
  width: number,
): void {
  const height = terminal.rows;
  const expected = tui
    .render(width)
    .map((line) => stripAnsi(line).trimEnd())
    .slice(-height);
  while (expected.length < height) expected.push("");
  expect(terminal.getViewport().map((line) => line.trimEnd())).toEqual(expected);
}

describe("single-line rendering components", () => {
  it("keeps the main activity line on one physical row when the message has newlines", () => {
    const line = new TuiActivityLine(
      {
        phase: "error",
        runId: "run-1",
        message: "fetch failed\n    at internal/process/next_tick",
      },
      { animate: false },
    );
    const rows = line.render(120);
    expect(rows).toHaveLength(1);
    expectPhysicalRows(rows);
    // The first part of the message must survive on the single row.
    expect(stripAnsi(rows[0] ?? "")).toContain("fetch failed");
  });

  it("keeps team rows on one physical row for multiline activity and names", () => {
    const row: LiveAgentRowModel = {
      name: "worker\n2",
      state: "running",
      action: "I am about to patch the helper\nand run the tests",
      startedAtMs: 0,
      updatedAtMs: 0,
    };
    const rows = renderLiveAgentArea([row], 120, { nowMs: 1_000 });
    expect(rows.length).toBeGreaterThan(0);
    expectPhysicalRows(rows);
  });

  it("keeps background task rows on one physical row for multiline commands and descriptions", () => {
    const panel = new TuiTaskPanel();
    panel.setBackgroundTasks([
      {
        taskId: "task-1",
        kind: "bash",
        ownerSessionId: "session-1",
        description: "Run the build\nand then the tests",
        command: "pnpm build\npnpm test",
        status: "running",
        createdAtMs: 0,
        updatedAtMs: 0,
      },
    ]);
    const rows = panel.render(120);
    expect(rows.length).toBeGreaterThan(0);
    expectPhysicalRows(rows);
    expect(stripAnsi(rows.join(" "))).toContain("pnpm build pnpm test");
  });
});

describe("main-screen differential renderer", () => {
  it("does not desync when a component emits a line with an embedded newline", async () => {
    const terminal = new VirtualTerminal(80, 24);
    const tui = new TuiMainScreen(terminal);
    let footer = "footer 1";
    tui.addChild({
      render: () => [
        "stable header",
        // Contract violation: one string, two physical rows.
        "tick row one\ntick row two",
        footer,
      ],
      invalidate() {},
    });
    tui.start();
    try {
      tui.renderNow();
      await terminal.flush();

      for (let tick = 2; tick <= 4; tick += 1) {
        footer = `footer ${tick}`;
        tui.renderNow();
        await terminal.flush();
      }

      expectViewportMatches(tui, terminal, 80);
    } finally {
      tui.stop();
    }
  });

  it("does not desync when a line above the cursor embeds a carriage return", async () => {
    const terminal = new VirtualTerminal(80, 24);
    const tui = new TuiMainScreen(terminal);
    let footer = "footer 1";
    tui.addChild({
      render: () => ["stable header", "cr row one\r\n", footer],
      invalidate() {},
    });
    tui.start();
    try {
      tui.renderNow();
      await terminal.flush();
      footer = "footer 2";
      tui.renderNow();
      await terminal.flush();
      expectViewportMatches(tui, terminal, 80);
    } finally {
      tui.stop();
    }
  });
});
