/**
 * Pure formatter for `frontmatter_too_large` skill diagnostics shown by `/status`.
 *
 * Diagnostics originate in the skills registry snapshot
 * (`SkillSnapshot.diagnostics`, code `frontmatter_too_large`, with additive
 * `path`/`bytes`/`limit` fields) but are not currently carried by any typed
 * TUI runtime surface: `TuiSkillList` and `TuiRuntimeDiagnostics` expose no
 * diagnostics field, and the registry-to-runtime handoff drops them. This
 * formatter therefore accepts `unknown` so any future wiring can pass the raw
 * diagnostics array (or a snapshot-shaped object) without a type change here.
 */

export interface FrontmatterTooLargeDiagnosticLike {
  readonly code?: unknown;
  readonly path?: unknown;
  readonly bytes?: unknown;
  readonly limit?: unknown;
}

export const MAX_STATUS_SKIPPED_FILES = 10;

const HEADER = 'Skipped (frontmatter over 64 KB):';

/**
 * Returns the `/status` section lines naming files skipped because their
 * frontmatter exceeded the limit, or an empty array when there are none.
 *
 * Malformed entries (non-object, wrong code, missing/blank path, non-finite
 * or non-positive `bytes`/`limit`) are skipped silently. Bytes are rendered
 * as plain integers. At most 10 files are listed; the remainder collapse to
 * a single `…and N more` line.
 */
export function formatFrontmatterTooLargeStatusLines(
  input: unknown,
): string[] {
  const valid = collectFrontmatterTooLargeDiagnostics(input);
  if (valid.length === 0) return [];

  const shown = valid.slice(0, MAX_STATUS_SKIPPED_FILES);
  const lines = [
    HEADER,
    ...shown.map(
      (entry) => `${entry.path} — frontmatter is ${entry.bytes} bytes (limit ${entry.limit})`,
    ),
  ];
  if (valid.length > MAX_STATUS_SKIPPED_FILES) {
    lines.push(`…and ${valid.length - MAX_STATUS_SKIPPED_FILES} more`);
  }
  return lines;
}

/**
 * Reads skill diagnostics from a runtime object without assuming a typed
 * surface exists yet. Preference order:
 * 1. `runtime.getSkillDiagnostics()` when the runtime exposes it.
 * 2. `runtime.listSkills()` result carrying an additive `diagnostics` array.
 * Any failure or absence resolves to `undefined` (no section is rendered).
 */
export async function readStatusSkillDiagnostics(
  runtime: unknown,
): Promise<unknown> {
  if (runtime === null || typeof runtime !== 'object') return undefined;
  const candidate = runtime as {
    getSkillDiagnostics?: unknown;
    listSkills?: unknown;
  };
  if (typeof candidate.getSkillDiagnostics === 'function') {
    try {
      return await (
        candidate.getSkillDiagnostics as (this: unknown) => Promise<unknown>
      ).call(runtime);
    } catch {
      return undefined;
    }
  }
  if (typeof candidate.listSkills === 'function') {
    try {
      const result = await (
        candidate.listSkills as (
          this: unknown,
          ...args: unknown[]
        ) => Promise<unknown>
      ).call(runtime);
      if (
        result !== null &&
        typeof result === 'object' &&
        'diagnostics' in result
      ) {
        return (result as { diagnostics: unknown }).diagnostics;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Returns a shallow copy of `inspection` with the skipped-file lines appended
 * to its warnings, or the original report unchanged when there are none.
 * The report panel renders the structured inspection (not plain content), so
 * the section must live here to be visible; `formatInspectionReport` already
 * renders warnings under a `Warnings:` heading.
 */
export function appendFrontmatterTooLargeStatusWarnings<T extends {
  readonly warnings?: readonly string[];
}>(inspection: T, input: unknown): T {
  const lines = formatFrontmatterTooLargeStatusLines(input);
  if (lines.length === 0) return inspection;
  return {
    ...inspection,
    warnings: [...(inspection.warnings ?? []), ...lines],
  };
}

/**
 * Convenience: appends the formatted section to `content` with a blank-line
 * separator, or returns `content` unchanged when there are no valid entries.
 */
export function appendFrontmatterTooLargeStatusSection(
  content: string,
  input: unknown,
): string {
  const lines = formatFrontmatterTooLargeStatusLines(input);
  if (lines.length === 0) return content;
  return `${content}\n\n${lines.join('\n')}`;
}

function collectFrontmatterTooLargeDiagnostics(
  input: unknown,
): Array<{ path: string; bytes: number; limit: number }> {
  const candidates = extractDiagnosticCandidates(input);
  const collected: Array<{ path: string; bytes: number; limit: number }> = [];
  for (const candidate of candidates) {
    const entry = toFrontmatterTooLarge(candidate);
    if (entry) collected.push(entry);
  }
  return collected;
}

function extractDiagnosticCandidates(input: unknown): unknown[] {
  if (Array.isArray(input)) return input;
  if (input !== null && typeof input === 'object') {
    const record = input as Record<string, unknown>;
    if (Array.isArray(record.diagnostics)) return record.diagnostics;
  }
  return [];
}

function toFrontmatterTooLarge(
  candidate: unknown,
): { path: string; bytes: number; limit: number } | undefined {
  if (candidate === null || typeof candidate !== 'object') return undefined;
  const record = candidate as FrontmatterTooLargeDiagnosticLike;
  if (record.code !== 'frontmatter_too_large') return undefined;
  const path = readNonBlankString(record.path);
  if (!path) return undefined;
  const bytes = readPositiveInteger(record.bytes);
  const limit = readPositiveInteger(record.limit);
  if (bytes === undefined || limit === undefined) return undefined;
  return { path, bytes, limit };
}

function readNonBlankString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.trunc(value);
}
