# Task Prompt: Port Selected Upstream Changes

Upstream source: the corresponding upstream codebase
Upstream HEAD: 83d6ef8 (edit line-number retry: restrict retry to strict read prefixes)
Baseline sourceRevision: 9b9885e42a3cf1a3df1cfa52a46e4fdb034cfcee (internal-only revision, not present in the upstream clone)

## Scope

Port upstream changes file by file into this repository. Apply each changed or new upstream file individually; do not merge upstream history. Review conflicts, deletions, new files, and missing source files before inclusion. Preserve public adaptations and in-process boundaries.

This is a bounded selective update: only the upstream `83d6ef8` fix (edit line-number retry) is ported. Unrelated upstream changes between the recorded baseline and `83d6ef8` are intentionally excluded.

## Ported files

| Upstream path | Public path | Status | Notes |
| --- | --- | --- | --- |
| `packages/agent-tools/src/shared/edit-line-number-retry.ts` | same | ported | Adds `isSingleEditNotFoundError`, skips `replace_all` (`replacedCount !== undefined`) and non-mismatch/write/storage errors, and restricts retry to single-edit exact-match failures. |
| `packages/agent-tools/src/shared/read-postprocess.ts` | same | ported | `stripLineNumberPrefixesFromBlock` requires `addLineNumbers`'s 6-wide right-aligned `N→` format with consecutive 1-indexed safe integers; legacy `N\\t` prefixes are rejected because they are byte-indistinguishable from TSV numeric columns. |
| `packages/agent-tools/test/desktop/local-edit-line-number-retry.test.ts` | same | EXCLUDED | The source test imports `CoreEditTool` and desktop local-tool modules that are absent from this baseline; desktop tool wiring differs. Revisit when the required core-tools dependency is present. |

No new source files were added, so `release/public-source.json` and `tsconfig.standalone.json` need no regeneration. `test/vitest-suites.json` is unchanged because the excluded test is not registered.

## Validation

Run `pnpm verify` on the reviewed commit with a clean tracked working tree. Update `release/extraction.json` `sourceRevision` only after all differences are reviewed. The upstream baseline `9b9885e4` is not available in the shallow clone; applicability was confirmed by diffing our `main` against upstream `83d6ef8` and verifying callers already thread `replacedCount` through `local-pi-tools.ts`.

## Excluded boundaries

- Upstream `third_party/pi-mono` changes (not part of this selective update).
- All other upstream commits between the baseline and `83d6ef8`.
