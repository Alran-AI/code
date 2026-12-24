/**
 * Default-thinking model-id classification for Anthropic models.
 *
 * These constants live in their own module without any provider SDK import so
 * that runtime code which only needs the classification (model resolution,
 * turn payload assembly) does not pull `@anthropic-ai/sdk` — and with it the
 * whole Anthropic provider module — into its static module graph. The provider
 * module itself stays lazy-loaded through the API registry; this module is the
 * only part of `providers/anthropic.ts` that headless surfaces may import
 * eagerly.
 */

export const DEFAULT_THINKING_MODEL_IDS = [
	"claude-opus-5",
	"claude-sonnet-5",
	"claude-fable-5",
	"claude-mythos-5",
	"claude-mythos-preview",
] as const;

export function isDefaultThinkingModelId(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const normalizedId = value.trim().toLowerCase();
	// BYOK owns the model's context configuration. Ignore only the exact [1m]
	// decoration for default-thinking classification; preserve the wire model id.
	const baseId = normalizedId.replace(/\[1m\]$/u, "");
	return (DEFAULT_THINKING_MODEL_IDS as readonly string[]).includes(baseId);
}