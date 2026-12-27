# Task: Ultra run hangs in review after all checks pass

Reference: GitHub issue #142 (author williott8411).

## Observed failure

`alran ultra "add a hello world script" --budget 1 --worker kilo-gateway/kilo-auto/free` reports 1 of 1 proven and 2 of 2 checks pass, but both reviews start and never finish (the run remains in `reviewing`). No branch is handed over; the result only exists as commit `be51da8` in the review worktrees.

The important distinction is between a settled reviewer result and a transient provider outcome. In the current engine, `outage` and `throttled` are treated as endpoint availability: the effect returns to `idle` and is retried without a `PolicyEvent`. Consequently `reduceExam()` does not increment the review seat's `tries`. A limit applied only to settled review attempts (or only in `exam.ts`) does not bound this loop.

## Expected behavior

- Every review has a bounded deadline and attempt budget, including repeated non-settled `outage` / `throttled` outcomes.
- The generic engine retry behavior for unrelated work remains unchanged.
- A proven candidate is handed over as a branch even when a review is unavailable or times out.
- An unavailable/unjudged review is never represented as a successful review.
- Status shows elapsed time for the currently running effect, derived from its persisted `startedAt`.

## Scope

- `packages/ultra/src` review orchestration, policy, engine state and board/status rendering.
- Inspect effect execution and retry transitions (including the path that handles provider `outage` / `throttled` without a `PolicyEvent`), review-seat attempt accounting, branch handover, and persisted effect timestamps.
- Existing leaf executors default read/review agents to a 30-minute timeout plus a 3-minute outer process buffer; preserve or deliberately reconcile those existing bounds rather than introducing an unbounded second retry loop.

## Acceptance criteria

1. A configurable review deadline/attempt budget bounds both settled reviewer failures and repeated non-settled provider `outage` / `throttled` outcomes. It must not disable or globally weaken retries for non-review work.
2. On exhaustion, record the review as unavailable/unjudged with an explicit reason; never synthesize an approval or successful review.
3. Once the candidate is proven and required non-review checks pass, hand over/create its branch even if one or more reviews are skipped, unavailable, or timed out. Preserve the actual review outcome in the result.
4. The board/status view displays elapsed time for the currently running effect using persisted `EffectState.startedAt`; it must not rely on a client-only timer or volatile process state.
5. Tests cover: a normal reviewer timeout; repeated `outage`; repeated `throttled`; attempt/deadline exhaustion; a settled reviewer rejection; preservation of generic retry behavior for unrelated work; and branch handover after an unavailable review.
6. Tests assert that exhaustion never records a passing review and that a proven candidate still reaches the delivery action.

## Deliverables

- Code changes in `packages/ultra/src`.
- Regression tests for every acceptance path above.
- Updated status/board rendering.
- A PR with validation results and a clear statement of which outcomes are unavailable versus passed.
