# Ultra: edits to upstream files

Alran Code keeps receiving upstream changes. Ultra lives in `packages/ultra` and in files of its own
under `packages/tui`. Every edit to a file that also exists upstream is listed here, so that a source
sync can re-apply or drop it on purpose.

| File | Edit | Since |
|---|---|---|
| `packages/tui/package.json` | dependency on `@alran/ultra` | Ultra 1 |
| `packages/tui/src/cli/main.ts` | argument normalisation for `alran ultra "<goal>"` | Ultra 1 |
| `packages/tui/src/cli/program.ts` | registers the `ultra` command | Ultra 1 |
| `packages/tui/src/tui/app.ts` | wires the `/ultra` flow and board | Ultra 1 |
| `packages/tui/src/tui/commands/catalog.ts` | `/ultra` catalogue entry | Ultra 1 |
| `packages/tui/src/tui/controller/product/command-flow.ts` | routes `/ultra` | Ultra 1 |
| `test/vitest-suites.json`, `release/*.json`, `pnpm-workspace.yaml`, `tsconfig.standalone.json` | registration of the package and its tests | Ultra 1 |
