// Managed `lockedEffortLevel` setting (upstream Claude Code parity).
//
// config.ts currently has no separate managed-settings file/layering: it loads
// the single `config.yaml` and every comparable lock/default key is parsed
// there. This key therefore lives at the top level of that same file, parsed
// by `resolveConfigFromRaw`, and simply never gets cleared by on-available
// default-model replacement (which scrubs model-bound fields like
// defaultModelThinking).

/** A reasoning-effort level such as "low" | "medium" | "high". Stored verbatim. */
export type LockedEffortLevel = string;

export interface LockedEffortParseResult {
  /** Trimmed, non-empty level, or undefined when unset/invalid. */
  readonly lockedEffortLevel?: LockedEffortLevel;
  /** Diagnostics for present-but-invalid values; never blocks startup (mirrors *Warnings fields on Config). */
  readonly warnings: readonly string[];
}

/**
 * Parse the raw `lockedEffortLevel` value.
 * - absent/null -> unset, no warning (byte-identical to today)
 * - non-empty string -> trimmed level
 * - empty/whitespace or non-string -> ignored, one diagnostic warning
 */
export function parseLockedEffortLevel(raw: unknown): LockedEffortParseResult {
  if (raw === undefined || raw === null) return { warnings: [] };
  if (typeof raw !== 'string' || !raw.trim()) {
    return {
      warnings: ['lockedEffortLevel must be a non-empty string; ignoring it.'],
    };
  }
  return { lockedEffortLevel: raw.trim(), warnings: [] };
}

function normalize(value?: string | null): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : undefined;
  return trimmed ? trimmed : undefined;
}

function normalizeOptions(
  options?: readonly (string | null | undefined)[] | null,
): string[] {
  if (!options?.length) return [];
  return Array.from(
    new Set(
      options
        .map((option) => (typeof option === 'string' ? option.trim() : ''))
        .filter((option) => option.length > 0),
    ),
  );
}

export interface ResolveEffectiveEffortInput {
  /** Managed lock, e.g. Config.lockedEffortLevel. */
  readonly lockedEffortLevel?: string | null;
  /** User/session choice, e.g. defaultModelThinking.effort or a per-turn override. */
  readonly requestedEffort?: string | null;
  /** Active model's declared effortOptions (per-model catalog). */
  readonly modelEffortOptions?: readonly (string | null | undefined)[] | null;
  /** Active model's catalog defaultEffort. */
  readonly modelDefaultEffort?: string | null;
}

export type EffectiveEffortSource = 'locked' | 'requested' | 'modelDefault';

export interface EffectiveEffortResolution {
  /** Level to apply; undefined only when nothing resolved (no lock/request/default). */
  readonly effectiveEffort?: string;
  /** Alias of effectiveEffort, per brief return-metadata naming. */
  readonly appliedEffort?: string;
  /**
   * Which tier supplied effectiveEffort. When the lock is set but unsupported,
   * this reports the tier that actually supplied the fallback value.
   */
  readonly source: EffectiveEffortSource;
  /** Normalized lock that was considered; undefined when none/invalid. */
  readonly lockedEffortLevel?: string;
  /** True only when the lock itself supplied effectiveEffort. */
  readonly lockApplied: boolean;
  /** Present when the lock was set but not applied (unsupported by the model). */
  readonly reason?: string;
}

/**
 * Pure, deterministic effort resolution. No I/O.
 *
 * Precedence: locked > requested > model default.
 *
 * Unsupported-lock choice (documented, mandatory by brief): the lock wins
 * only when the active model's effortOptions are empty/absent (no declared
 * vocabulary to contradict it) or contain the locked level verbatim. When
 * effortOptions are declared and do not contain the lock, we do NOT clamp to
 * the nearest level (that would silently invent a level the admin never
 * chose); instead we fall back to the model defaultEffort (skipping the
 * requested effort the lock was meant to override) and report
 * lockApplied:false with a reason. Only when the model declares no
 * defaultEffort do we degrade to a supported requested effort, then the
 * options midpoint. With no lock, precedence is the historical
 * requested > modelDefault, with unsupported requested values skipped.
 */
export function resolveEffectiveEffort(
  input: ResolveEffectiveEffortInput,
): EffectiveEffortResolution {
  const locked = normalize(input.lockedEffortLevel);
  const requested = normalize(input.requestedEffort);
  const modelDefault = normalize(input.modelDefaultEffort);
  const options = normalizeOptions(input.modelEffortOptions);
  const supported = (level: string) => options.length === 0 || options.includes(level);

  if (locked && supported(locked)) {
    return {
      effectiveEffort: locked,
      appliedEffort: locked,
      source: 'locked',
      lockedEffortLevel: locked,
      lockApplied: true,
    };
  }

  const fallbackReason = locked
    ? `lockedEffortLevel "${locked}" is not supported by the active model; falling back`
    : undefined;

  // Unsupported lock: brief mandates falling back to the model default
  // (not the user request the lock was meant to override). The requested
  // tier is only a last resort when the model declares no default at all.
  if (locked && modelDefault) {
    return {
      effectiveEffort: modelDefault,
      appliedEffort: modelDefault,
      source: 'modelDefault',
      lockedEffortLevel: locked,
      lockApplied: false,
      reason: fallbackReason,
    };
  }

  if (requested && supported(requested)) {
    return {
      effectiveEffort: requested,
      appliedEffort: requested,
      source: 'requested',
      ...(locked ? { lockedEffortLevel: locked } : {}),
      lockApplied: false,
      ...(fallbackReason ? { reason: fallbackReason } : {}),
    };
  }

  // Model default: apply even if not in options (catalogs may omit the list
  // or the default is fixed without editable options — same rule as the TUI).
  if (modelDefault) {
    return {
      effectiveEffort: modelDefault,
      appliedEffort: modelDefault,
      source: 'modelDefault',
      ...(locked ? { lockedEffortLevel: locked } : {}),
      lockApplied: false,
      ...(fallbackReason ? { reason: fallbackReason } : {}),
    };
  }

  if (options.length > 0) {
    const midpoint = options[Math.floor(options.length / 2)];
    return {
      effectiveEffort: midpoint,
      appliedEffort: midpoint,
      source: 'modelDefault',
      ...(locked ? { lockedEffortLevel: locked } : {}),
      lockApplied: false,
      ...(fallbackReason ? { reason: fallbackReason } : {}),
    };
  }

  return {
    source: 'modelDefault',
    ...(locked ? { lockedEffortLevel: locked } : {}),
    lockApplied: false,
    ...(fallbackReason ? { reason: fallbackReason } : {}),
  };
}

/** Convenience: just the lock, for call sites that only need the effective level. */
export function getLockedEffortLevel(config: {
  readonly lockedEffortLevel?: string | null;
}): string | undefined {
  return normalize(config.lockedEffortLevel);
}
