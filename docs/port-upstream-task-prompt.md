# Task Prompt: Port Upstream MiniMax Changes

Upstream repository: MiniMax-AI/minimax-code
Upstream HEAD: 83d6ef8 fix(agent-tools): restrict edit line-number retry to strict read prefixes (#721)
Baseline sourceRevision: 9b9885e42a3cf1a3df1cfa52a46e4fdb034cfcee (not available in shallow clone)

## Scope
Port upstream changes file by file into this repository. Apply each changed or new upstream file individually; do not merge upstream history. Review conflicts, deletions, new files, and missing source files before inclusion. Preserve public adaptations and in-process boundaries.

## Ported files
(To be populated as files are reviewed and applied individually.)

## Validation
Run pnpm verify on the reviewed commit with a clean tracked working tree. Update release/extraction.json sourceRevision only after all differences are reviewed.