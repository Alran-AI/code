import {
  OUTPUT_STYLE_MAX_LENGTH,
  normalizeOutputStyle,
  outputStylePromptAddition,
} from '@alran/config';

/**
 * The persisted output-style setting (mirrors `promptSuggestionSetting`):
 * absent, or resolving undefined, when the Runtime cannot read or persist it.
 */
export interface TuiOutputStyleSetting {
  read(): Promise<string | undefined>;
  write(style: string): Promise<string | undefined>;
}

/** The /output-style command's full outcome, so the picker-less flow stays testable. */
export interface TuiOutputStyleResult {
  /** Exact hint line to show (current style, or confirmation of the new one). */
  readonly hint: string;
}

/** Raised when a custom style exceeds the limit; the previous style is retained. */
export class TuiOutputStyleTooLongError extends Error {
  readonly maxLength = OUTPUT_STYLE_MAX_LENGTH;
  constructor() {
    super(`Custom output styles are limited to ${OUTPUT_STYLE_MAX_LENGTH} characters.`);
    this.name = 'TuiOutputStyleTooLongError';
  }
}

const usageHint = (): string =>
  `Usage: /output-style [default | concise | explanatory | <style text ≤${OUTPUT_STYLE_MAX_LENGTH} chars>]`;

/**
 * Applies one `/output-style` invocation against the setting port.
 *
 * - No argument: reads and reports the current style.
 * - `default` / `concise` / `explanatory`: sets that built-in.
 * - Anything else: sets it as custom free text (trimmed, ≤500 chars).
 * - Over-long custom text: throws {@link TuiOutputStyleTooLongError} without
 *   writing, so the caller can retain the previous style with a usage hint.
 *
 * Built-in names are matched case-insensitively via `normalizeOutputStyle`.
 */
export async function applyOutputStyle(
  setting: TuiOutputStyleSetting,
  args: string,
): Promise<TuiOutputStyleResult> {
  const trimmed = args.trim();
  if (!trimmed) {
    const current = await setting.read();
    if (current === undefined) throw new Error('unavailable');
    const normalized = normalizeOutputStyle(current);
    const style = normalized.ok ? normalized.style : 'default';
    return {
      hint:
        style === 'default'
          ? 'Output style: default · no style instruction added · /output-style <default | concise | explanatory | text> to change'
          : `Output style: ${style}${style === 'concise' || style === 'explanatory' ? '' : ' (custom)'} · /output-style default to reset`,
    };
  }
  const normalized = normalizeOutputStyle(trimmed);
  if (!normalized.ok) throw new TuiOutputStyleTooLongError();
  const effective = await setting.write(normalized.style);
  if (effective === undefined) throw new Error('unavailable');
  const style = normalizeOutputStyle(effective);
  const effectiveStyle = style.ok ? style.style : effective;
  return {
    hint:
      effectiveStyle === 'default'
        ? 'Output style: default · no style instruction added · /output-style concise or explanatory to change'
        : `Output style set to ${effectiveStyle}${effectiveStyle === 'concise' || effectiveStyle === 'explanatory' ? '' : ' (custom)'} · applied to new turns`,
  };
}

/**
 * The system-prompt addition for the current persisted style.
 *
 * Injection site (out of this worker's boundary): system-prompt assembly lives
 * in local-runtime-v2 —
 * `packages/local-runtime-v2/src/service/turn-system/agent-host/preparation/config/local-agent-config-builder.ts`,
 * function `buildSystemPrompt` (line ~747), where `composePromptParts` assembles
 * the final prompt. The runtime should append this text (e.g. as an extra
 * prompt part) next to the memory/skill layers there. Until that lands, the
 * TUI exposes the addition through this port so the wiring is one line.
 */
export async function getOutputStylePromptAddition(
  setting: TuiOutputStyleSetting | undefined,
): Promise<string> {
  if (!setting) return '';
  const style = await setting.read().catch(() => undefined);
  return outputStylePromptAddition(style);
}

export { usageHint as outputStyleUsageHint };
