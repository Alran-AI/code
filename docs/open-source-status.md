# Source status

## Version and evidence baseline

| Field | Value |
| --- | --- |
| Product baseline (imported source) | TUI 0.4.12 |
| Current source target | TUI 0.7.2 |
| Current capability target | TUI 0.7.2 |
| Source revision | `9b9885e42a3cf1a3df1cfa52a46e4fdb034cfcee` |
| Import commit | `c59cf5377045aa1a3e699c242d089b73b7cdc2ad` |
| Import date | 2026-09-18 |
| Import tree ID | `327eb838c8bdc3da70d9e5f165ca6162a1d15545` |
| Distribution | standalone-source |
| Internal Git history | not imported |

The **product baseline** is the reviewed 0.4.12 CLI snapshot that was imported into this repository. It is pinned in `release/extraction.json` as `productBaseline` and `sourceRevision`.

The **current source target** (TUI 0.7.2) is the version this source projection aims to match. The separate workspace and embedded-tool versions are described in each package's own manifest; the workspace root reports `1.7.0` and the `@ottili/alran-code` package reports `1.7.0`.

Internal Git history was not imported. Desktop HTTP/generated transports, cloud handoff, private packaging, and unrelated desktop additions remain excluded from this standalone source distribution.

## What was verified

Before import, `pnpm verify` passed all 14 applicable gates at the implementation revision, including capability tests, on macOS arm64 with Node.js 26.4.0 and pnpm 9.12.0. History, exported-source, and built-distribution Gitleaks scans completed without unaddressed findings.

On the imported commit, the Linux and macOS Source verification jobs passed; the Windows job was cancelled by the immediate README follow-up. A future source release still needs a completed final-revision platform matrix, Node compatibility run, and source candidate.

Fresh login/logout, cross-platform interactive acceptance, and a validated three-platform source candidate remain **NOT RUN / unavailable** for the imported revision.
