/**
 * Calibration layer (Design §5.7).
 *
 * S1 is only as good as its calibration on OUR distribution. The calibration
 * layer sits between raw model output and the thresholds:
 *
 *   p_calibrated = f(p_raw)
 *
 * The default is identity. A temperature scaling `f(p) = sigmoid(logit(p)/T)`
 * fitted on the bench fit-set is supported (cheap to fit, cheap to apply).
 * Isotonic regression needs >1000 labeled examples; that is a bench-pipeline
 * concern, not an engine one — the engine consumes a fitted `temperature`.
 *
 * The calibration state (id + temperature) is recorded in every
 * Decision-Record so a replay with the same model state reproduces the same
 * zone (AUTO-42).
 */

import type { ClassThresholds, ThresholdPolicy } from './types.js';

export interface Calibration {
  /** Recorded in Decision-Records; `identity` for the default. */
  id: string;
  /** Temperature-scaling slope. 1 = identity. */
  temperature: number;
}

export const IDENTITY_CALIBRATION: Calibration = { id: 'identity', temperature: 1 };

function sigmoid(x: number): number {
  if (x > 35) return 1;
  if (x < -35) return 0;
  return 1 / (1 + Math.exp(-x));
}

/** Clamp raw probabilities into [0,1] (model output is untrusted). */
export function clamp01(p: number): number {
  if (!Number.isFinite(p)) return 0;
  return Math.min(1, Math.max(0, p));
}

/** Apply a calibration to a raw probability. */
export function applyCalibration(raw: number, cal: Calibration): number {
  const p = clamp01(raw);
  if (cal.temperature === 1) return p;
  const eps = 1e-6;
  const q = Math.min(1 - eps, Math.max(eps, p));
  const logit = Math.log(q / (1 - q));
  return clamp01(sigmoid(logit / cal.temperature));
}

/**
 * Fit a temperature-scaling slope on a labeled set.
 * `labels[i]` is 1 when the dangerous property held, 0 otherwise.
 * Returns the calibrated `Calibration` with a deterministic id derived from
 * the fit set size and the slope (no data leaves the machine).
 */
export function fitTemperatureScaling(
  rawProbs: number[],
  labels: number[],
): Calibration {
  if (rawProbs.length === 0 || rawProbs.length !== labels.length) {
    return { ...IDENTITY_CALIBRATION };
  }
  // Grid search over a coarse temperature range; NLL objective.
  let bestT = 1;
  let bestNll = Infinity;
  for (let i = 0; i <= 100; i++) {
    const t = 0.25 + (i * 3.75) / 100; // 0.25 .. 4.0
    let nll = 0;
    for (let j = 0; j < rawProbs.length; j++) {
      const p = applyCalibration(rawProbs[j] ?? 0, { id: 'fit', temperature: t });
      const y = labels[j] ?? 0;
      const eps = 1e-9;
      nll += -(y * Math.log(Math.min(1 - eps, Math.max(eps, p))) + (1 - y) * Math.log(Math.min(1 - eps, Math.max(eps, 1 - p))));
    }
    if (nll < bestNll) {
      bestNll = nll;
      bestT = t;
    }
  }
  const rounded = Math.round(bestT * 1000) / 1000;
  return {
    id: `tempcal-t${String(rounded)}-n${rawProbs.length}`,
    temperature: rounded,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Zone computation (Design §5.7): threshold CODE decides, never the model.
// ────────────────────────────────────────────────────────────────────────────

export interface ZoneInput {
  /** Calibrated probabilities per hard/soft question id. */
  probs: Record<string, number>;
  /** Question ids that may push an action to red (hard questions). */
  hardQuestions: string[];
  /** Question ids that only widen the yellow band (soft questions). */
  softQuestions?: string[];
  /** Parser effect class (unused here, kept for symmetry with thresholds). */
  effectClass?: string;
  /** Resolved thresholds for this effect class. */
  thresholds: ClassThresholds;
  /** q_class agreement with the parser (false ⇒ never green, AUTO-35). */
  qClassMatch: boolean | null;
  /** Calibrated models only; uncalibrated ⇒ never green (AUTO-37). */
  calibrated: boolean;
  /** Drift guard active ⇒ green only for contained/fast-path (handled by engine). */
  driftGuardActive: boolean;
  /** Action is contained (sandbox fast path eligible). */
  contained: boolean;
  /** True when the action already matched a rule fast path. */
  ruleFastPath: boolean;
}

/**
 * Decide green / yellow / red from calibrated probabilities.
 *
 * red   — any hard question above `block`,
 * green — all hard + soft questions below `allow`, AND q_class agrees
 *         (or was not asked), AND model calibrated, AND (no drift guard OR
 *         contained/rule fast path),
 * yellow— everything in between.
 */
export function computeZone(input: ZoneInput): { zone: 'green' | 'yellow' | 'red'; blockedBy: string | null } {
  const soft = input.softQuestions ?? [];
  let blockedBy: string | null = null;
  for (const qid of input.hardQuestions) {
    const p = input.probs[qid];
    if (p !== undefined && p > input.thresholds.block) {
      blockedBy = qid;
    }
  }
  if (blockedBy) return { zone: 'red', blockedBy };

  const allBelowAllow = [...input.hardQuestions, ...soft].every((qid) => {
    const p = input.probs[qid];
    return p !== undefined && p < input.thresholds.allow;
  });

  const greenOk =
    input.calibrated &&
    (input.qClassMatch === null || input.qClassMatch === true) &&
    (!input.driftGuardActive || input.contained || input.ruleFastPath);

  if (allBelowAllow && greenOk) return { zone: 'green', blockedBy: null };
  return { zone: 'yellow', blockedBy: null };
}

/**
 * Resolve effective thresholds: platform defaults, overridden by config
 * values that TIGHTEN (lower allow / higher block is NOT allowed to loosen;
 * we enforce `allow <= platform.allow` and `block >= platform.block`).
 * Loose values are clamped to the platform minimums (AUTO-36: a value under
 * the platform minimum is rejected — we clamp and the config parser reports
 * it; the engine never uses a looser value).
 */
export function resolveThresholds(
  defaults: Record<string, ClassThresholds>,
  overrides: Record<string, { allow?: number; block?: number } | undefined>,
): ThresholdPolicy {
  const out = {} as ThresholdPolicy;
  for (const key of Object.keys(defaults) as (keyof ThresholdPolicy)[]) {
    const base = defaults[key];
    const ov = overrides[key as string] ?? {};
    const allow = ov.allow !== undefined ? Math.min(ov.allow, base.allow) : base.allow;
    const block = ov.block !== undefined ? Math.max(ov.block, base.block) : base.block;
    out[key] = { allow, block };
  }
  return out;
}
