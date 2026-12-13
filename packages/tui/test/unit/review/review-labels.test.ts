import { describe, expect, it } from 'vitest';

import {
  parseTuiReviewResult,
  renderReviewResultText,
  truncateReviewFindingTitle,
  MAX_REVIEW_FINDING_TITLE_LENGTH,
  type ReviewResultV1,
} from '../../../src/review/result.js';
import { projectTuiReviewMessage } from '../../../src/review/projection.js';
import type { TuiMessage } from '../../../src/runtime/stream-events.js';

const SHA256 = `sha256:${'a'.repeat(64)}`;

function annotation(id: string, title: string, content = 'Finding body.'): string {
  return (
    `<annotation id="${id}" kind="code-review" priority="P1">` +
    `<target type="file" uri="src/demo.ts">` +
    `<selector type="line-range" side="new" start-line="10" end-line="10" anchor-revision="${SHA256}" context-before="1" context-after="1" />` +
    `</target><title>${title}</title><content>${content}</content></annotation>`
  );
}

function reviewXml(...annotations: string[]): string {
  return (
    `<annotation-result version="2" source="code-review" review-run-id="review_1" trigger="slash" mode="inline" verdict="needs-changes">` +
    `<summary>Found issues.</summary><annotations>${annotations.join('')}</annotations></annotation-result>`
  );
}

function graphemeLength(value: string): number {
  const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
  return [...segmenter.segment(value)].length;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('review finding label (title) truncation', () => {
  it('accepts a 10,000-char label and truncates it to cap + ellipsis', () => {
    const longTitle = 'x'.repeat(10_000);
    const parsed = parseTuiReviewResult(reviewXml(annotation('annotation_1', longTitle)));
    expect(parsed).toBeDefined();
    const title = parsed!.findings[0]!.title;
    expect(title).toBe(`${'x'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH)}…`);
    expect(graphemeLength(title)).toBe(MAX_REVIEW_FINDING_TITLE_LENGTH + 1);
    expect(renderReviewResultText(parsed!)).toContain(title);
  });

  it('leaves a title exactly at the cap unchanged', () => {
    const atCap = 'a'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH);
    expect(truncateReviewFindingTitle(atCap)).toBe(atCap);
    const parsed = parseTuiReviewResult(reviewXml(annotation('annotation_1', atCap)));
    expect(parsed!.findings[0]!.title).toBe(atCap);
  });

  it('truncates a title one over the cap', () => {
    const over = 'a'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH + 1);
    expect(truncateReviewFindingTitle(over)).toBe(
      `${'a'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH)}…`,
    );
  });

  it('does not split surrogate pairs when truncating emoji labels', () => {
    const emojiTitle = '😀'.repeat(250);
    const truncated = truncateReviewFindingTitle(emojiTitle);
    expect(truncated).toBe(`${'😀'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH)}…`);
    expect(hasLoneSurrogate(truncated)).toBe(false);
    expect(graphemeLength(truncated)).toBe(MAX_REVIEW_FINDING_TITLE_LENGTH + 1);

    const parsed = parseTuiReviewResult(reviewXml(annotation('annotation_1', emojiTitle)));
    expect(parsed!.findings[0]!.title).toBe(truncated);
    expect(hasLoneSurrogate(parsed!.findings[0]!.title)).toBe(false);
  });

  it('does not split grapheme clusters (ZWJ sequences)', () => {
    const family = '👨‍👩‍👧‍👦';
    const truncated = truncateReviewFindingTitle(family.repeat(250));
    expect(truncated).toBe(`${family.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH)}…`);
    expect(hasLoneSurrogate(truncated)).toBe(false);
    expect(graphemeLength(truncated)).toBe(MAX_REVIEW_FINDING_TITLE_LENGTH + 1);
  });

  it('keeps every finding when one label is overlong, and preserves content in full', () => {
    const longContent = 'body '.repeat(2_000);
    const xml = reviewXml(
      annotation('annotation_1', 'Short title', 'First body.'),
      annotation('annotation_2', 'y'.repeat(10_000), longContent),
      annotation('annotation_3', 'Third title', 'Third body.'),
    );
    const parsed = parseTuiReviewResult(xml);
    expect(parsed).toBeDefined();
    expect(parsed!.findings).toHaveLength(3);
    expect(parsed!.findings[0]!.title).toBe('Short title');
    expect(parsed!.findings[1]!.title).toBe(
      `${'y'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH)}…`,
    );
    expect(parsed!.findings[1]!.content).toBe(longContent.trim());
    expect(parsed!.findings[2]!.title).toBe('Third title');
    expect(renderReviewResultText(parsed!)).toContain(longContent.trim());
  });

  it('falls back to numbered Finding labels for empty titles instead of dropping the finding', () => {
    const xml = reviewXml(
      annotation('annotation_1', 'Real title'),
      annotation('annotation_2', '   ', 'Body without a label.'),
    );
    const parsed = parseTuiReviewResult(xml);
    expect(parsed).toBeDefined();
    expect(parsed!.findings).toHaveLength(2);
    expect(parsed!.findings[0]!.title).toBe('Real title');
    expect(parsed!.findings[1]!.title).toBe('Finding 2');
    expect(renderReviewResultText(parsed!)).toContain('[P1] Finding 2');
  });

  it('truncates titles in rendered text for results built outside the parser', () => {
    const result: ReviewResultV1 = {
      schemaVersion: 1,
      type: 'review.result',
      scope: 'local_changes',
      verdict: 'needs_changes',
      summary: 'Summary.',
      findings: [
        {
          id: 'annotation_1',
          priority: 'P2',
          targetType: 'file',
          path: 'src/demo.ts',
          title: 'z'.repeat(5_000),
          content: 'Body.',
        },
      ],
    };
    const text = renderReviewResultText(result);
    expect(text).toContain(`[P2] ${'z'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH)}…`);
    expect(text).not.toContain('z'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH + 2));
  });

  it('projects an overlong-label review as succeeded instead of failed', () => {
    const message = {
      kind: 'review_result',
      content: reviewXml(annotation('annotation_1', 'q'.repeat(10_000))),
      origin: { reviewOutcome: 'needs_changes' },
    } as unknown as TuiMessage;
    const projected = projectTuiReviewMessage(message);
    expect(projected?.status).toBe('succeeded');
    expect(projected?.result?.findings[0]!.title).toBe(
      `${'q'.repeat(MAX_REVIEW_FINDING_TITLE_LENGTH)}…`,
    );
  });
});
