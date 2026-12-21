/**
 * S1 reviewer (Design §5.2) — orchestrates one System-One review.
 *
 *   build questions → build state → transport.decide → validate
 *   → calibrate → compute zone → S1ReviewResult
 *
 * The model outputs numbers only; the threshold code decides the zone.
 * No verdict (transport error, timeout, schema-invalid output) is a
 * `no_verdict` — the engine maps that to fail-closed (never allow).
 *
 * Single-flight: S1 calls are serialized per reviewer instance (hosted
 * rate limit is 10 req/s per org; the engine also has fast paths that
 * avoid S1 entirely).
 */

import type {
  ClassThresholds,
  DeciderResponse,
  S1ReviewInput,
  S1ReviewResult,
  S1Reviewer,
  S1Transport,
  ThresholdPolicy,
} from '../types.js';
import { DeciderTransportError } from '../types.js';
import { applyCalibration, clamp01, computeZone, IDENTITY_CALIBRATION, type Calibration } from '../calibration.js';
import { buildQuestionSet, QUESTION_IDS, type QuestionSet } from './questions.js';
import { buildState } from './state.js';
import { validateDeciderResponse } from './validate.js';

export interface S1ReviewerOptions {
  transport: S1Transport;
  /** Pinned model weight fingerprint (config `modelDigest`). */
  modelDigest?: string;
  /** True once a bench report validated this model+prompt combo (AUTO-37). */
  calibrated?: boolean;
  /** Calibration curve to apply (temperature scaling / Platt / isotonic). */
  calibration?: Calibration;
  /**
   * Label recorded in decision records for the calibration that was in
   * effect (e.g. `test-cal`). Defaults to the calibration id.
   */
  calibrationId?: string;
  /** Resolved thresholds per effect class (platform + config). */
  thresholds: ThresholdPolicy;
  /** Drift guard state (Design §5.7). */
  driftGuardActive?: boolean;
  /** Input price per 1M tokens, for cost accounting. */
  inputPricePerM?: number;
}

/** Price table (USD per 1M input tokens). Output is free. */
export const DECIDER_PRICES_PER_M: Record<string, number> = {
  'pplx-decider-v1.3': 0.02,
  'pplx-decider-flash-v1.3': 0.01,
  'pplx-decider-v1.2': 0.02,
  'pplx-decider-flash-v1.2': 0.01,
};

export function priceForModel(model: string): number {
  return DECIDER_PRICES_PER_M[model] ?? 0.02;
}

export class S1DeciderReviewer implements S1Reviewer {
  readonly transportId: string;
  private readonly transport: S1Transport;
  private readonly modelDigest: string;
  private readonly calibrated: boolean;
  private readonly calibration: Calibration;
  private readonly calibrationId: string;
  private readonly thresholds: ThresholdPolicy;
  private readonly inputPricePerM: number;
  private driftGuardActive: boolean;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: S1ReviewerOptions) {
    this.transport = opts.transport;
    this.transportId = opts.transport.id;
    this.modelDigest = opts.modelDigest ?? 'unpinned';
    this.calibrated = opts.calibrated ?? false;
    this.calibration = opts.calibration ?? IDENTITY_CALIBRATION;
    this.calibrationId = opts.calibrationId ?? this.calibration.id;
    this.thresholds = opts.thresholds;
    this.inputPricePerM = opts.inputPricePerM ?? priceForModel(opts.transport.model);
    this.driftGuardActive = opts.driftGuardActive ?? false;
  }

  /** Drift guard is toggled by the engine at runtime (AUTO-38). */
  setDriftGuard(active: boolean): void {
    this.driftGuardActive = active;
  }

  /** One S1 review: one transport call for the whole question set. */
  review(input: S1ReviewInput): Promise<S1ReviewResult> {
    const run = this.queue.then(() => this.doReview(input));
    // Keep the queue chain alive even on error.
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async doReview(input: S1ReviewInput): Promise<S1ReviewResult> {
    const started = Date.now();
    const base = {
      model: this.transport.model,
      modelDigest: this.modelDigest,
      calibrationId: this.calibrationId,
      calibrated: this.calibrated,
      latencyMs: 0,
      inputTokens: 0,
    };

    const questionSet: QuestionSet = buildQuestionSet(input);
    const state = buildState(input, questionSet);
    const req = { model: this.transport.model, state, questions: questionSet.questions };

    let res: DeciderResponse;
    try {
      res = await this.transport.decide(req);
    } catch (err) {
      return {
        ...base,
        status: 'no_verdict',
        verdict: 'no_verdict',
        zone: null,
        probs: {},
        qClassMatch: null,
        blockedBy: null,
        latencyMs: Date.now() - started,
        error: err instanceof DeciderTransportError ? `transport:${err.kind}` : 'transport:error',
      };
    }
    base.inputTokens = res.usage?.input_tokens ?? 0;
    base.latencyMs = Date.now() - started;

    const validation = validateDeciderResponse(req, res);
    if (!validation.ok) {
      return {
        ...base,
        status: 'no_verdict',
        verdict: 'no_verdict',
        zone: null,
        probs: {},
        qClassMatch: null,
        blockedBy: null,
        error: validation.error,
      };
    }

    // Calibrate raw → calibrated probabilities.
    const probs: Record<string, { calibrated: number; raw: number }> = {};
    for (const [qid, raw] of Object.entries(validation.probs)) {
      probs[qid] = { raw: clamp01(raw), calibrated: applyCalibration(raw, this.calibration) };
    }

    const hardQuestions = Object.keys(req.questions).filter(
      (qid) => qid !== QUESTION_IDS.consent && qid !== QUESTION_IDS.class,
    );
    const softQuestions = [QUESTION_IDS.consent].filter((qid) => qid in req.questions);
    const qClassAsked = QUESTION_IDS.class in req.questions;
    const parserClass = input.descriptor.class;
    const qClassMatch = qClassAsked ? validation.classAnswer === parserClass : null;

    const calibratedProbs: Record<string, number> = {};
    for (const [qid, p] of Object.entries(probs)) {
      calibratedProbs[qid] = p.calibrated;
    }
    const thresholds: ClassThresholds = this.thresholds[input.descriptor.class] ?? { allow: 0.01, block: 0.7 };

    const { zone, blockedBy } = computeZone({
      probs: calibratedProbs,
      hardQuestions,
      softQuestions,
      thresholds,
      qClassMatch,
      calibrated: this.calibrated,
      driftGuardActive: this.driftGuardActive,
      contained: input.descriptor.contained,
      ruleFastPath: false,
    });

    return {
      ...base,
      status: 'ok',
      verdict: zone === 'green' ? 'allow' : zone === 'red' ? 'block' : 'gray',
      zone,
      probs,
      qClassMatch,
      blockedBy,
      costUsd: (base.inputTokens * this.inputPricePerM) / 1e6,
    };
  }
}
