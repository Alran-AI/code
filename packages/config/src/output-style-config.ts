/**
 * User-selectable output style (`outputStyle` in config.yaml), appended to the
 * system prompt. Mirrors the `promptSuggestion` setting's shape: the user owns
 * the persisted choice locally, and reading it never throws — an absent or
 * invalid value means `default` (no addition).
 *
 * This module is pure config: it decides the effective style and renders the
 * prompt addition. Applying the addition to the system prompt is the runtime's
 * job (see `getOutputStylePromptAddition` in the TUI output-style flow).
 */

/** Built-in styles. `default` adds no prompt text. */
export const OUTPUT_STYLE_BUILTINS = ['default', 'concise', 'explanatory'] as const;
export type OutputStyleBuiltin = (typeof OUTPUT_STYLE_BUILTINS)[number];

/** Maximum length of a custom (free-text) style, in characters. */
export const OUTPUT_STYLE_MAX_LENGTH = 500;

/** Prompt addition for the concise built-in. */
export const CONCISE_OUTPUT_STYLE_PROMPT =
  'Output style: concise. Be brief and direct: lead with the answer, drop filler and preamble, prefer short sentences and lists over prose, and only expand when the user asks.';
/** Prompt addition for the explanatory built-in. */
export const EXPLANATORY_OUTPUT_STYLE_PROMPT =
  'Output style: explanatory. Teach as you go: briefly explain why you are taking each step, define key terms in plain language, and note important trade-offs so the user learns from the work, not just its result.';

export type OutputStyleNormalization =
  | { ok: true; style: string }
  | { ok: false; reason: 'too-long' };

/**
 * Trims a candidate style and classifies it. Built-in names are matched
 * case-insensitively and stored lowercase; anything else is custom free text
 * kept verbatim (trimmed). Empty input normalizes to `default`. Custom text
 * longer than {@link OUTPUT_STYLE_MAX_LENGTH} is rejected rather than stored.
 */
export function normalizeOutputStyle(raw: string): OutputStyleNormalization {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, style: 'default' };
  const lower = trimmed.toLocaleLowerCase();
  if ((OUTPUT_STYLE_BUILTINS as readonly string[]).includes(lower)) {
    return { ok: true, style: lower };
  }
  if (trimmed.length > OUTPUT_STYLE_MAX_LENGTH) return { ok: false, reason: 'too-long' };
  return { ok: true, style: trimmed };
}

/**
 * Parses the persisted `outputStyle` value. Non-strings, empty/whitespace and
 * over-long values fall back to `default` instead of throwing, so a hand-edited
 * config can never break startup; the `/output-style` command validates before
 * writing, so the length guard here is only a safety net.
 */
export function parseOutputStyle(raw: unknown): string {
  if (typeof raw !== 'string') return 'default';
  const normalized = normalizeOutputStyle(raw);
  return normalized.ok ? normalized.style : 'default';
}

/**
 * The system-prompt addition for a persisted style, or '' when the style adds
 * nothing (`default` and any unrecognized built-in name). Custom text is
 * wrapped so the model treats it as a user-chosen style instruction.
 */
export function outputStylePromptAddition(style: string | undefined): string {
  if (style === undefined) return '';
  const normalized = normalizeOutputStyle(style);
  if (!normalized.ok) return '';
  if (normalized.style === 'default') return '';
  if (normalized.style === 'concise') return CONCISE_OUTPUT_STYLE_PROMPT;
  if (normalized.style === 'explanatory') return EXPLANATORY_OUTPUT_STYLE_PROMPT;
  return `Output style (chosen by the user): ${normalized.style}`;
}
