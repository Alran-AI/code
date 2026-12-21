import { describe, expect, it } from "vitest";

import {
  LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS,
  renderLocalSkillsCatalogResult,
  resolveLocalSkillCatalogBudgetTokens,
} from "../../src/skills/catalog.js";

const tokenEstimator = {
  estimateTextTokens: (text: string) => Math.ceil(text.length / 4),
};

describe("local skill catalog token budget", () => {
  it("caps catalogs at 2,500 tokens and scales smaller contexts at 1.5%", () => {
    expect(LOCAL_SKILL_CATALOG_MAX_BUDGET_TOKENS).toBe(2_500);
    expect(resolveLocalSkillCatalogBudgetTokens()).toBe(2_500);
    expect(resolveLocalSkillCatalogBudgetTokens(200_000)).toBe(2_500);
    expect(resolveLocalSkillCatalogBudgetTokens(128_000)).toBe(1_920);
    expect(resolveLocalSkillCatalogBudgetTokens(32_000)).toBe(480);
    expect(resolveLocalSkillCatalogBudgetTokens(0)).toBe(2_500);
  });

  it("keeps every skill name and protected core descriptions while shortening other descriptions", () => {
    const skills = [
      {
        name: "alran-code-product",
        description: "Protected product guidance. ".repeat(30),
        builtin: true,
      },
      {
        name: "alran-tools-master",
        description: "Protected tool guidance. ".repeat(30),
        builtin: true,
      },
      ...Array.from({ length: 48 }, (_, index) => ({
        name: `builtin-skill-${String(index).padStart(2, "0")}`,
        description: `Built-in workflow ${index}. ${"Detailed guidance. ".repeat(48)}`,
        builtin: true,
      })),
      ...Array.from({ length: 24 }, (_, index) => ({
        name: `external-skill-${String(index).padStart(2, "0")}`,
        description: `External workflow ${index}. ${"Detailed guidance. ".repeat(48)}`,
        builtin: false,
      })),
    ];

    const result = renderLocalSkillsCatalogResult(skills, {
      contextWindowTokens: 128_000,
      tokenEstimator,
    });

    expect(result.softOverflow).toBe(true);
    expect(result.hardOverflow).toBe(false);
    expect(
      tokenEstimator.estimateTextTokens(result.catalog),
    ).toBeLessThanOrEqual(1_920);
    expect(result.catalog).toContain(
      `- alran-code-product: ${skills[0]!.description.trimEnd()}`,
    );
    expect(result.catalog).toContain(
      `- alran-tools-master: ${skills[1]!.description.trimEnd()}`,
    );
    for (const skill of skills) {
      expect(result.catalog).toContain(`- ${skill.name}`);
    }
    expect(result.catalog).not.toContain("Detailed guidance. ".repeat(48));
  });
});
