# Task: Ultra run hangs in review after all checks pass

Reference: GitHub issue #142 (author williott8411).

## Problem
`alran ultra "add a hello world script" --budget 1 --worker kilo-gateway/kilo-auto/free` reports 1 of 1 proven and 2 of 2 checks pass, but both reviews start and never finish (run shows ~18m, still "reviewing"). No branch is handed over; the result only exists as commit be51da8 in the review worktrees.

## Expected behavior
- Reviews have a timeout (and retry or are reported as skipped).
- A proven result is always handed over as a branch.
- Status shows how long the current step has been running.

## Scope
- `packages/ultra/src` review orchestration, policy, engine state.
- Search for review step handling, timeouts, branch handover logic.

## Acceptance criteria
1. Review step has a configurable timeout; on timeout it retries once or marks skipped and continues.
2. On proven result, a branch is created/handed over even if review is skipped/timed out.
3. Status output includes elapsed time for current step.
4. Add tests for timeout + handover.

## Deliverables
- Code changes in packages/ultra.
- Tests.
- PR with validation results.
