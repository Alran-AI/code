import { describe, expect, it } from "vitest";
import {
  renderLiveAgentArea,
  type LiveAgentRowModel,
} from "../../src/tui/agent-team/live-agent-area.js";
import type {
  TuiAgentTeamMember,
  TuiAgentTeamMemberStatus,
  TuiAgentTeamSnapshot,
} from "../../src/tui/agent-team/model.js";
import { TuiTaskPanel } from "../../src/tui/shell/task-panel.js";

const NOW = 1_000_000_000;

function row(overrides: Partial<LiveAgentRowModel> & { name: string }): LiveAgentRowModel {
  return {
    state: "running",
    startedAtMs: NOW - 120_000,
    updatedAtMs: NOW,
    ...overrides,
  };
}

describe("renderLiveAgentArea", () => {
  it("is hidden while nothing is active", () => {
    expect(renderLiveAgentArea([], 140, { nowMs: NOW })).toEqual([]);
  });

  it("is hidden on very narrow terminals", () => {
    const lines = renderLiveAgentArea([row({ name: "Main" })], 15, { nowMs: NOW });
    expect(lines).toEqual([]);
  });

  it("renders one live row with rail, state word, name, action and elapsed time", () => {
    const lines = renderLiveAgentArea(
      [row({ name: "Main", action: "Read 1 file" })],
      140,
      { nowMs: NOW },
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("▎");
    expect(lines[0]).toContain("running");
    expect(lines[0]).toContain("Main");
    expect(lines[0]).toContain("Read 1 file");
    expect(lines[0]).toContain("2min0s");
  });

  it("orders attention states first, then live work, then settled rows", () => {
    const lines = renderLiveAgentArea(
      [
        row({ name: "done-agent", state: "done", startedAtMs: NOW - 500_000, finishedAtMs: NOW - 400_000 }),
        row({ name: "live-agent" }),
        row({ name: "approval-agent", state: "approval" }),
        row({ name: "failed-agent", state: "failed" }),
      ],
      140,
      { nowMs: NOW },
    );
    expect(lines.join("\n")).toContain("approval-agent");
    const indexOf = (name: string) => lines.findIndex((line) => line.includes(name));
    expect(indexOf("approval-agent")).toBeLessThan(indexOf("failed-agent"));
    expect(indexOf("failed-agent")).toBeLessThan(indexOf("live-agent"));
    expect(indexOf("live-agent")).toBeLessThan(indexOf("done-agent"));
  });

  it("folds overflow rows into a +N more line", () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      row({ name: `agent-${String(index + 1)}`, startedAtMs: NOW - 100_000 + index * 1000 }),
    );
    const lines = renderLiveAgentArea(rows, 140, { nowMs: NOW });
    expect(lines).toHaveLength(5);
    expect(lines[4]).toContain("+2 more");
  });

  it("marks a stalled running row after the threshold", () => {
    const fresh = renderLiveAgentArea(
      [row({ name: "Main", updatedAtMs: NOW - 100_000 })],
      140,
      { nowMs: NOW },
    );
    expect(fresh[0]).not.toContain("no output");
    const stalled = renderLiveAgentArea(
      [row({ name: "Main", updatedAtMs: NOW - 200_000 })],
      140,
      { nowMs: NOW },
    );
    expect(stalled[0]).toContain("! no output for 3m");
  });

  it("shows the token rate only on wide terminals", () => {
    const narrow = renderLiveAgentArea(
      [row({ name: "Main", tokenRatePerSecond: 60 })],
      80,
      { nowMs: NOW },
    );
    expect(narrow[0]).not.toContain("tok/s");
    const wide = renderLiveAgentArea(
      [row({ name: "Main", tokenRatePerSecond: 60, tokenRateEstimated: true })],
      140,
      { nowMs: NOW },
    );
    expect(wide[0]).toContain("· ~60 tok/s");
  });

  it("cuts the action first and keeps the full name", () => {
    const lines = renderLiveAgentArea(
      [
        row({
          name: "very-long-worker-name",
          action: "Reading packages/tui/src/tui/transcript/view.ts in detail",
        }),
      ],
      80,
      { nowMs: NOW },
    );
    expect(lines[0]).toContain("very-long-worker-name");
    expect(lines[0]).not.toContain("in detail");
    expect(lines[0].length).toBeLessThanOrEqual(80);
  });

  it("uses a fixed elapsed clock for finished rows", () => {
    const lines = renderLiveAgentArea(
      [row({ name: "Main", state: "done", startedAtMs: NOW - 90_000, finishedAtMs: NOW - 30_000 })],
      140,
      { nowMs: NOW },
    );
    expect(lines[0]).toContain("1min0s");
  });
});

describe("TuiTaskPanel work summary", () => {
  function snapshot(
    members: Array<
      Pick<
        TuiAgentTeamMember,
        "sessionId" | "agentName" | "status"
      > & Partial<TuiAgentTeamMember>
    >,
  ): TuiAgentTeamSnapshot {
    return {
      rootSessionId: "root",
      capturedAtMs: NOW,
      summary: {
        total: members.length,
        running: 0,
        waiting: 0,
        queued: 0,
        done: 0,
        failed: 0,
        stopped: 0,
      },
      members: members.map((member) => ({
        parentSessionId: "root",
        task: "task",
        phase: "running",
        activity: "",
        toolCount: 0,
        startedAtMs: NOW - 60_000,
        updatedAtMs: NOW,
        ...member,
      })),
    };
  }

  it("shows live team members as rail rows and hides settled members", () => {
    const panel = new TuiTaskPanel();
    expect(panel.render(100)).toEqual([]);
    panel.setAgentTeam(
      snapshot([
        { sessionId: "a1", agentName: "verifier", status: "running" as TuiAgentTeamMemberStatus, activity: "checking output" },
        { sessionId: "a2", agentName: "planner", status: "done" as TuiAgentTeamMemberStatus },
      ]),
    );
    const lines = panel.render(100).join("\n");
    expect(lines).toContain("▎");
    expect(lines).toContain("running verifier");
    expect(lines).toContain("checking output");
    expect(lines).not.toContain("planner");
  });

  it("maps waiting members to the approval state", () => {
    const panel = new TuiTaskPanel();
    panel.setAgentTeam(
      snapshot([
        { sessionId: "a1", agentName: "worker", status: "waiting" as TuiAgentTeamMemberStatus, activity: "permission" },
      ]),
    );
    expect(panel.render(100).join("\n")).toContain("approval");
  });
});
