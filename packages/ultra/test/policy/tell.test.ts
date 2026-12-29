import { describe, expect, it } from 'vitest';
import type { Action, EngineEvent, ModelChoice } from '../../src/engine/index.js';
import { describe as describeStep, isJudgingStep, selfReviewLabel, tell } from '../../src/policy/index.js';

const AT = Date.UTC(2026, 0, 1, 12, 34);
const CLOCK = new Date(AT).toTimeString().slice(0, 5);

const action = (key: string): Action => ({ key, kind: 'model', input: null });

const intent = (key: string, run: number, model?: ModelChoice): EngineEvent =>
  ({ type: 'effect.intent', action: action(key), run, ...(model ? { model } : {}), seq: 1, at: AT } as EngineEvent);

const critic: ModelChoice = { role: 'critic', model: 'solo', endpoint: 'free' };

describe('the words of a step', () => {
  it('knows which steps are reviews', () => {
    for (const key of [
      'contract/critic-1',
      'judge/v2/critic-1',
      'build/core/1/review-diff-1',
      'accept/3/review-behaviour-1',
      'core/1.1/refute-1',
      'core/1.1/dispute-1',
    ]) {
      expect(isJudgingStep(key), key).toBe(true);
    }
    for (const key of [
      'build/core/1/work',
      'build/core/1/check-1',
      'contract/write-1',
      'judge/v1/trial',
      'accept/1/check-1',
      'merge/core/1/check-1',
    ]) {
      expect(isJudgingStep(key), key).toBe(false);
    }
  });

  it('replaces the claim of another model when the reviewer is the author', () => {
    expect(selfReviewLabel('contract/critic-1', 'another model compares that with your request')).toBe(
      'self-review, not independent: the same model compares that with your request',
    );
    expect(selfReviewLabel('judge/v1/critic-1', 'another model looks for mistakes in the checks')).toBe(
      'self-review, not independent: the same model looks for mistakes in the checks',
    );
  });

  it('adds the mark to judging steps that do not claim another model', () => {
    expect(selfReviewLabel('build/core/1/review-diff-1', 'core: reviewing the change')).toBe(
      'core: reviewing the change (self-review, not independent)',
    );
    expect(selfReviewLabel('core/1.1/dispute-1', 'the same check fails again: is the check wrong?')).toBe(
      'the same check fails again: is the check wrong? (self-review, not independent)',
    );
  });

  it('leaves steps that are not reviews alone', () => {
    expect(selfReviewLabel('build/core/1/work', 'core: building, attempt 1')).toBe('core: building, attempt 1');
  });
});

describe('the log of a run', () => {
  it('names a self-review as such, next to the step', () => {
    const lines = tell(intent('contract/critic-1', 1, { ...critic, selfReview: true }));
    expect(lines).toEqual([`${CLOCK}  self-review, not independent: the same model compares that with your request  (solo)`]);
  });

  it('keeps the words of a review that really is by another model', () => {
    expect(tell(intent('contract/critic-1', 1, critic))).toEqual([
      `${CLOCK}  another model compares that with your request  (solo)`,
    ]);
  });

  it('marks a leaf review in the log too', () => {
    const lines = tell(intent('build/core/1/review-diff-1', 1, { ...critic, role: 'reviewer', selfReview: true }));
    expect(lines[0]).toContain('core: reviewing the change (self-review, not independent)');
  });

  it('does not mark a worker that has to try the same model again', () => {
    const lines = tell(intent('build/core/2/work', 1, { ...critic, role: 'worker', selfReview: true }));
    expect(lines[0]).toContain('core: building, attempt 2');
    expect(lines[0]).not.toContain('self-review');
  });

  it('says nothing for a step started again', () => {
    expect(tell(intent('contract/critic-1', 2, { ...critic, selfReview: true }))).toEqual([]);
  });

  it('describes repeated steps only when asked', () => {
    expect(describeStep('build/core/1/review-diff-2')).toBeUndefined();
    expect(describeStep('build/core/1/review-diff-2', true)).toBe('core: reviewing the change');
  });
});