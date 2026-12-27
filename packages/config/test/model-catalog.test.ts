import { describe, expect, it } from "vitest";
import {
  ALRAN_MODELS,
  isRetiredAlranModel,
  retiredAlranModelIds,
  type AlranModelConfig,
} from "../src/alran-model-catalog.js";
import { isRetiredModelConfig, listPickerModelIds } from "../src/model-availability.js";
import {
  ALRAN_MODEL_TO_GATEWAY_ID,
  isByokOttiliModel,
  resolveOttiliCatalogModelId,
  resolveOttiliModelId,
} from "../src/ottili-model-map.js";

describe("ALRAN_MODELS catalog", () => {
  it("offers exactly the three models the Ottili AI Gateway serves", () => {
    expect(Object.keys(ALRAN_MODELS).sort()).toEqual(
      ["Alran-Werk", "anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5"].sort(),
    );
    expect(ALRAN_MODELS["Alran-Werk"]!.name).toBe("Ottili Werk 1.1");
    expect(ALRAN_MODELS["anthropic/claude-sonnet-5.5"]!.name).toBe("Claude Sonnet 5.5");
    expect(ALRAN_MODELS["anthropic/claude-opus-5.5"]!.name).toBe("Claude Opus 5.5");
  });

  it("gives the partner models the context and output limits the gateway publishes", () => {
    for (const id of ["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]) {
      expect(ALRAN_MODELS[id]!.limit).toEqual({ context: 1_000_000, output: 128_000 });
      expect(ALRAN_MODELS[id]!.max_data_class).toBe("public");
    }
  });

  it("gateway-id map covers every catalog model with no orphans", () => {
    for (const id of Object.keys(ALRAN_MODELS)) expect(ALRAN_MODEL_TO_GATEWAY_ID).toHaveProperty(id);
    for (const id of Object.keys(ALRAN_MODEL_TO_GATEWAY_ID)) expect(ALRAN_MODELS).toHaveProperty(id);
  });

  it("declares inline image support for every model whose modality accepts images", () => {
    for (const model of Object.values(ALRAN_MODELS)) {
      const acceptsImages = Array.isArray(model.modalities?.input) && model.modalities.input.includes("image");
      expect(model.capabilities?.support_image).toBe(acceptsImages);
      expect(model.capabilities?.support_video).toBeUndefined();
    }
  });

  it("offers a reasoning level for the models that reason, and none the gateway would refuse", () => {
    // The gateway accepts exactly these levels for the Claude models and always reasons. "none" is
    // not offered, because the upstream rejects it; "minimal"/"max" are Werk's vocabulary, not
    // Anthropic's.
    for (const id of ["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]) {
      expect(ALRAN_MODELS[id]!.thinking?.effortOptions).toEqual(["low", "medium", "high", "xhigh"]);
      expect(ALRAN_MODELS[id]!.thinking?.defaultEffort).toBe("medium");
      expect(ALRAN_MODELS[id]!.thinking_config?.mode).toBe("always_on");
    }
    expect(ALRAN_MODELS["Alran-Werk"]!.thinking?.effortOptions).toContain("minimal");
    // Werk can also be told not to think at all — as a variant, not as an effort level.
    expect(ALRAN_MODELS["Alran-Werk"]!.variants?.["none-thinking"]).toBeDefined();
  });
});

describe("retired model flag", () => {
  const catalog: Record<string, AlranModelConfig> = {
    current: { name: "Current" },
    old: { name: "Old", retired: true },
    alsoOld: { name: "Also old", retired: true },
    deprecatedOnly: { name: "Deprecated only", status: "deprecated" },
  };

  it("reports retired ids from the flag", () => {
    expect(retiredAlranModelIds(catalog)).toEqual(["old", "alsoOld"]);
    expect(isRetiredAlranModel(catalog, "old")).toBe(true);
    expect(isRetiredAlranModel(catalog, "current")).toBe(false);
    expect(isRetiredAlranModel(catalog, "missing")).toBe(false);
  });

  it("treats only an explicit retired flag as retired", () => {
    expect(isRetiredModelConfig({ retired: true })).toBe(true);
    expect(isRetiredModelConfig({ status: "deprecated" })).toBe(false);
    expect(isRetiredModelConfig({})).toBe(false);
    expect(isRetiredModelConfig(undefined)).toBe(false);
  });

  it("hides retired models except the active one", () => {
    const config = { provider: { alran: { models: catalog } } };
    expect(listPickerModelIds(config, "alran", "current", "en-local" as never)).toEqual([
      "current",
      "deprecatedOnly",
    ]);
    expect(listPickerModelIds(config, "alran", "old", "en-local" as never)).toEqual([
      "current",
      "old",
      "deprecatedOnly",
    ]);
    expect(listPickerModelIds(config, "alran", undefined, "en-local" as never)).toEqual([
      "current",
      "deprecatedOnly",
    ]);
  });

  it("keeps an empty catalog empty", () => {
    expect(listPickerModelIds({ provider: { alran: { models: {} } } }, "alran", "old", "en-local" as never)).toEqual([]);
    expect(listPickerModelIds({}, "alran", "old", "en-local" as never)).toEqual([
      "Alran-Werk",
      "anthropic/claude-sonnet-5.5",
      "anthropic/claude-opus-5.5",
    ]);
    expect(retiredAlranModelIds({})).toEqual([]);
  });
});

describe("gateway routing", () => {
  it("routes Werk and the partner models to the ids the gateway serves", () => {
    expect(resolveOttiliModelId("Alran-Werk")).toBe("ottili/werk-1.1");
    expect(resolveOttiliModelId("werk")).toBe("ottili/werk-1.1");
    expect(resolveOttiliModelId(undefined)).toBe("ottili/werk-1.1");
    expect(resolveOttiliModelId("anthropic/claude-sonnet-5.5")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveOttiliModelId("anthropic/claude-opus-5.5")).toBe("anthropic/claude-opus-5.5");
    expect(resolveOttiliModelId("ottili/werk-1.1")).toBe("ottili/werk-1.1");
  });

  it("never falls back to Werk for an unknown model", () => {
    expect(() => resolveOttiliModelId("openai/gpt-6-astra")).toThrow(/No Ottili AI Platform gateway route/u);
  });

  it("knows the short names and which models run on the customer's own key", () => {
    expect(resolveOttiliCatalogModelId("sonnet")).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveOttiliCatalogModelId("Werk")).toBe("Alran-Werk");
    expect(isByokOttiliModel("anthropic/claude-opus-5.5")).toBe(true);
    expect(isByokOttiliModel("opus")).toBe(true);
    expect(isByokOttiliModel("werk")).toBe(false);
  });
});
