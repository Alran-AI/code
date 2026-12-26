import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_BUILTIN_SKILL_IDS } from "@alran/config";
import { resolveFeatureAwareBuiltinSkillNames } from "../../src/agent/feature-owned-skills.js";

const file = fileURLToPath(new URL("../../assets/skills/scheduled-runs/SKILL.md", import.meta.url));

const withTools = (tools: ("bash" | "read")[]) => ({
  persona: { enabled: true },
  tools,
  builtinTools: undefined,
  skills: undefined,
  features: { alran: false, delegation: false, webSearch: false },
});

describe("scheduled-runs builtin skill", () => {
  it("lets the agent create schedules when the user asks, with the safety rules", () => {
    expect(AGENT_BUILTIN_SKILL_IDS).toContain("scheduled-runs");
    const text = readFileSync(file, "utf8");
    expect(text).toMatch(/^---\r?\nname: scheduled-runs\r?\n/u);
    expect(text).toContain("alran schedule add");
    expect(text).toContain("--time-limit");
    expect(text).toContain("never on your own initiative");
    expect(text).toContain("--permission full` only when the user asked");
  });

  it("is offered only to agents that can run commands", () => {
    expect(resolveFeatureAwareBuiltinSkillNames(withTools(["bash"]), { cuModeActive: false })).toContain("scheduled-runs");
    expect(resolveFeatureAwareBuiltinSkillNames(withTools(["read"]), { cuModeActive: false })).not.toContain("scheduled-runs");
  });
});
