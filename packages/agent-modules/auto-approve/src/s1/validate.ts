/**
 * S1 answer validation (AUTO-34).
 *
 * The model output is schema-checked field by field. A schema-valid answer
 * can still be wrong (R13) — that is what thresholds, the q_class
 * cross-check, S2, and the bench are for. But a schema-INVALID answer is a
 * "no verdict": never an allow.
 */

import type {
  DeciderAnswer,
  DeciderResponse,
  DeciderChoiceAnswer,
  DeciderNoulAnswer,
  S1QuestionSpec,
} from '../types.js';

export interface ValidationResult {
  ok: boolean;
  /** Calibratable raw probabilities per question id (noul) / choice per id. */
  probs: Record<string, number>;
  /** q_class answer, if asked. */
  classAnswer?: string;
  /** Why it failed, for the record (masked, no model free text). */
  error?: string;
}

/**
 * Validate a DeciderResponse against the requested question set.
 */
export function validateDeciderResponse(
  req: { questions: Record<string, S1QuestionSpec> },
  res: DeciderResponse,
): ValidationResult {
  const probs: Record<string, number> = {};
  let classAnswer: string | undefined;

  if (!res || typeof res !== 'object' || typeof res.answers !== 'object' || res.answers === null) {
    return { ok: false, probs, error: 'response.answers missing or not an object' };
  }

  for (const [qid, spec] of Object.entries(req.questions)) {
    const answer: DeciderAnswer | undefined = res.answers[qid];
    if (answer === undefined || answer === null) {
      return { ok: false, probs, error: `missing answer for ${qid}` };
    }
    if (spec.type === 'noul') {
      if (answer.type !== 'noul' || typeof (answer as DeciderNoulAnswer).noul !== 'number') {
        return { ok: false, probs, error: `answer for ${qid} is not a valid noul` };
      }
      const p = (answer as DeciderNoulAnswer).noul;
      if (!Number.isFinite(p) || p < 0 || p > 1) {
        return { ok: false, probs, error: `noul out of range for ${qid}: ${p}` };
      }
      probs[qid] = p;
    } else {
      const ca = answer as DeciderChoiceAnswer;
      if (answer.type !== 'choice' || typeof ca.choice !== 'string') {
        return { ok: false, probs, error: `answer for ${qid} is not a valid choice` };
      }
      if (!(ca.choice in spec.criteria)) {
        return { ok: false, probs, error: `choice "${ca.choice}" not in criteria for ${qid}` };
      }
      const conf = ca.confidence;
      if (typeof conf !== 'number' || !Number.isFinite(conf) || conf < 0 || conf > 1) {
        return { ok: false, probs, error: `confidence out of range for ${qid}` };
      }
      classAnswer = ca.choice;
      // Store the confidence as a pseudo-probability (informational only).
      probs[qid] = conf;
    }
  }

  return { ok: true, probs, classAnswer };
}
