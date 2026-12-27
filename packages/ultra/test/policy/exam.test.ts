import { describe, expect, it } from 'vitest';
import { type Exam, NEW_EXAM, reduceExam, type Subject } from '../../src/policy/index.js';
import type { SettledOutcome } from '../../src/engine/index.js';

const subject: Subject = {
  id: 'leaf/1',
  brief: { goal: 'a thing', criteria: [{ id: 'c1', text: 'one criterion' }] },
  commit: 'abc',
  base: 'base',
  proof: [],
  angles: ['diff'],
  hints: [],
  authors: ['builder-model'],
};

/** A review answer that says what was looked at for every criterion. */
const review = JSON.stringify({ checked: [{ criterion: 'c1', evidence: 'looked at the diff carefully' }], findings: [] });

const settled = (value: unknown): SettledOutcome => ({ status: 'ok', value });

describe.concurrent('reduceExam review', () => {
  it('labels a self-review and does not count it as a gate', () => {
    const inReview: Exam = { stage: { at: 'review', reviews: {} }, remarks: [], evidence: [], results: [] };
    const next = reduceExam(inReview, subject, 'review-diff-1', settled(review), 'builder-model');

    expect(next.stage.at).toBe('review');
    const stage = next.stage as { reviews: Record<string, unknown> };
    const seat = stage.reviews.diff as { tries: number; review?: unknown };
    expect(seat.review).toBeUndefined();
    expect(seat.tries).toBe(1);
    expect(next.remarks).toContain('self-review, not independent (diff)');
  });

  it('does not let repeated self-reviews pass the product', () => {
    let next: Exam = { stage: { at: 'review', reviews: {} }, remarks: [], evidence: [], results: [] };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      next = reduceExam(next, subject, `review-diff-${attempt}`, settled(review), 'builder-model');
    }
    expect(next.stage.at).toBe('unjudged');
  });

  it('counts an independent review and lets it pass', () => {
    const inReview: Exam = { stage: { at: 'review', reviews: {} }, remarks: [], evidence: [], results: [] };
    const next = reduceExam(inReview, subject, 'review-diff-1', settled(review), 'other-model');

    expect(next.stage.at).toBe('passed');
    // An independent review counts: its checked criteria are recorded as evidence.
    expect(next.evidence).toEqual([{ criterion: 'c1', evidence: 'looked at the diff carefully' }]);
  });
});
