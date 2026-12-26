# Task Prompt: Port Upstream MiniMax Changes

Upstream repository: MiniMax-AI/minimax-code
Upstream HEAD: 83d6ef8 fix(agent-tools): restrict edit line-number retry to strict read prefixes (#721)
Baseline sourceRevision: 9b9885e42a3cf1a3df1cfa52a46e4fdb034cfcee (internal-only revision, not present in the upstream clone)

## Scope

Port upstream changes file by file into this repository. Apply each changed or new upstream file individually; do not merge upstream history. Review conflicts, deletions, new files, and missing source files before inclusion. Preserve public adaptations and in-process boundaries.

This is a bounded selective update: only the upstream `83d6ef8` fix (edit line-number retry) is ported. Unrelated upstream changes between the recorded baseline and `83d6ef8` are intentionally excluded.

## Ported files

| Upstream path | Public path | Status | Notes |
| --- | --- | --- | --- |
| `packages/agent-tools/src/shared/edit-line-number-retry.ts` | same | ported | Byte-identical to upstream `83d6ef8`. Adds `isSingleEditNotFoundError`, skips `replace_all` (`replacedCount !== undefined`) and non-mismatch/write/storage errors, restricts retry to single-edit exact-match failures. |
| `packages/agent-tools/src/shared/read-postprocess.ts` | same | ported | Byte-identical to upstream `83d6ef8`. `stripLineNumberPrefixesFromBlock` now requires `addLineNumbers`'s 6-wide right-aligned `N→` format with consecutive 1-indexed safe integers; legacy `N\t` prefixes are rejected because they are byte-indistinguishable from TSV numeric columns. |
| `packages/agent-tools/test/desktop/local-edit-line-number-retry.test.ts` | same | EXCLUDED | New upstream test. Not ported: it imports `../../src/core-tools/index.js` (CoreEditTool) and `LocalEditTool`/`LocalReadTool` from `../../src/desktop/local-pi-tools.js`, neither of which exist in this baseline, and the desktop tool wiring differs. Revisit when the `core-tools` dependency is present. |

No new source files were added, so `release/public-source.json` and `tsconfig.standalone.json` need no regeneration. `test/vitest-suites.json` is unchanged because the excluded test is not registered.

## Validation

Run `pnpm verify` on the reviewed commit with a clean tracked working tree. Update `release/extraction.json` `sourceRevision` only after all differences are reviewed. The upstream baseline `9b9885e4` is not available in the shallow clone; applicability was confirmed by diffing our `main` against upstream `83d6ef8` and verifying callers already thread `replacedCount` through `local-pi-tools.ts`.

## Excluded boundaries

- Upstream `third_party/pi-mono` changes (not part of this selective update).
- All other upstream commits between the baseline and `83d6ef8`.
