import type { ModelCapabilitiesConfig, ModelConfig } from "./config.js";

/**
 * Catalog entry shape. `retired` marks a model the gateway no longer serves:
 * it is kept in the catalog so persisted selections naming it still resolve,
 * but the `/model` picker hides it unless it is the model in use. This is
 * distinct from `ModelConfig.status: "deprecated"`, which is a lifecycle
 * hint with no picker behaviour.
 */
export interface AlranModelConfig extends ModelConfig {
  readonly retired?: boolean;
}

/** Whether `modelId` is flagged `retired` in the given catalog. */
export function isRetiredAlranModel(
  catalog: Readonly<Record<string, AlranModelConfig>>,
  modelId: string,
): boolean {
  return catalog[modelId]?.retired === true;
}

/** Ids of every entry flagged `retired` in the given catalog, in catalog order. */
export function retiredAlranModelIds(
  catalog: Readonly<Record<string, AlranModelConfig>>,
): readonly string[] {
  return Object.entries(catalog)
    .filter(([, model]) => model.retired === true)
    .map(([modelId]) => modelId);
}

/**
 * Shared first-run catalog; an existing remote snapshot remains authoritative.
 *
 * The keys are the CLI's internal model identities. They own thinking modes,
 * effort levels, and context-window selection. The Ottili AI Platform model id
 * for each entry is resolved at the request boundary by `resolveOttiliModelId`.
 */
const ALRAN_ATTACHMENT_CAPABILITIES: ModelCapabilitiesConfig = {
  max_image_bytes_inline: 10_485_760,
  max_video_bytes_inline: 52_428_800,
  max_request_body_bytes: 67_108_864,
  max_attachments_count: 4,
  // Alle drei Gateway-Modelle lesen Text und Bilder (modalities.input enthält "image"); deshalb dürfen
  // angehängte Bilder inline an den Modell-Request gesendet werden. Video wird nicht angeboten.
  support_image: true,
};

/** Capabilities shared by the partner models (Claude, routed by the Ottili AI Gateway). */
const ALRAN_EXTERNAL_ATTACHMENT_CAPABILITIES: ModelCapabilitiesConfig = {
  max_image_bytes_inline: 10_485_760,
  max_video_bytes_inline: 52_428_800,
  max_request_body_bytes: 67_108_864,
  max_attachments_count: 4,
  max_images_per_request: 20,
  // Claude Sonnet/Opus 5.5 lesen Bilder; Bild-Anhänge dürfen inline an den Modell-Request gesendet werden.
  support_image: true,
};

/**
 * The three models Alran Code offers through the Ottili AI Gateway.
 *
 *   Alran-Werk                     -> ottili/werk-1.1             billed by Ottili: the welcome credit pays
 *   anthropic/claude-sonnet-5.5    -> anthropic/claude-sonnet-5.5 runs on the customer's own Anthropic key (BYOK)
 *   anthropic/claude-opus-5.5      -> anthropic/claude-opus-5.5   runs on the customer's own Anthropic key (BYOK)
 *
 * The gateway serves nothing else today: Fels, Kern and Werk Pro are planned or retired there and
 * answer `model_not_available`, so they are not offered. A persisted default that names a model no
 * longer in this catalogue is replaced by the default (`replaceStaleOfficialDefaultModel`).
 * The Claude models run on the customer's own Anthropic API key: the customer adds it in the Ottili AI
 * Platform (Settings → Provider keys), the gateway sends their requests to Anthropic with it, and
 * Anthropic bills the customer. Ottili charges nothing for them — no token price, no service fee. The
 * gateway refuses them with `byok_key_required` while no working key is stored. Third-party providers
 * (a key configured in Alran Code itself) are configured separately and are called directly, never
 * through the gateway.
 */
export const ALRAN_MODELS: Record<string, AlranModelConfig> = {
  // Werk -> ottili/werk-1.1. The default model, and the one the welcome credit pays for.
  "Alran-Werk": {
    name: "Ottili Werk 1.1",
    family: "coding",
    attachment: true,
    reasoning: true,
    tool_call: true,
    temperature: true,
    // The upstream model reads text and images. It does not read video, and the CLI must not offer to
    // send one: the request would be refused after the person attached it.
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 1000000, output: 256000 },
    options: { reasoningSummary: "auto" },
    thinking: {
      effortOptions: ["minimal", "low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
    },
    thinking_config: { mode: "switchable", default_value: "true" },
    variants: {
      "none-thinking": { thinking: { type: "disabled" } },
      thinking: { thinking: { type: "adaptive" } },
    },
    capabilities: ALRAN_ATTACHMENT_CAPABILITIES,
  },

  // Claude Sonnet 5.5 (Anthropic, through the Ottili AI Gateway -> OpenRouter)
  "anthropic/claude-sonnet-5.5": {
    name: "Claude Sonnet 5.5",
    family: "anthropic",
    attachment: true,
    reasoning: true,
    tool_call: true,
    temperature: false,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 1000000, output: 128000 },
    // Claude 5.5 always reasons — the upstream refuses `effort: none` ("Reasoning is mandatory for
    // this endpoint") — but the *level* is the customer's choice: the gateway maps low/medium/high/
    // xhigh onto the levels Anthropic's API takes. Without these options the CLI showed no reasoning
    // selector for the two partner models at all, while the gateway was accepting an effort for them.
    thinking: {
      effortOptions: ["low", "medium", "high", "xhigh"],
      defaultEffort: "medium",
    },
    thinking_config: { mode: "always_on" },
    variants: {
      thinking: { thinking: { type: "adaptive" } },
    },
    max_data_class: "public",
    capabilities: ALRAN_EXTERNAL_ATTACHMENT_CAPABILITIES,
  },

  // Claude Opus 5.5 (Anthropic, through the Ottili AI Gateway -> OpenRouter)
  "anthropic/claude-opus-5.5": {
    name: "Claude Opus 5.5",
    family: "anthropic",
    attachment: true,
    reasoning: true,
    tool_call: true,
    temperature: false,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 1000000, output: 128000 },
    // Claude 5.5 always reasons — the upstream refuses `effort: none` ("Reasoning is mandatory for
    // this endpoint") — but the *level* is the customer's choice: the gateway maps low/medium/high/
    // xhigh onto the levels Anthropic's API takes. Without these options the CLI showed no reasoning
    // selector for the two partner models at all, while the gateway was accepting an effort for them.
    thinking: {
      effortOptions: ["low", "medium", "high", "xhigh"],
      defaultEffort: "medium",
    },
    thinking_config: { mode: "always_on" },
    variants: {
      thinking: { thinking: { type: "adaptive" } },
    },
    max_data_class: "public",
    capabilities: ALRAN_EXTERNAL_ATTACHMENT_CAPABILITIES,
  },
};
