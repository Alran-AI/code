# Architecture

Alran Code is Ottili's terminal coding agent. It builds on MIT-licensed upstream material (see
`THIRD_PARTY_NOTICES.md`); the tool system and the terminal UI come from there. The agent loop is
our own (see "The agent engine"). This document says what Alran Code adds and where the boundaries
are.

## The three parts and who owns what

| Part | Repository | What it does for Alran Code |
|---|---|---|
| Alran Code (this repo) | `alran-code` | The `alran` CLI: terminal UI, `alran exec`, agent loop, tools, Plugins, account commands. |
| Ottili Platform | `ottili-platform` | Sign-in (Keycloak behind the Platform), sessions, companies, shared projects, the wallet. `https://platform.ottili.one` |
| Ottili AI Platform | `alran-platform` | The AI Gateway (`https://ai.ottili.one/v1`): models, metering, the credit rule, usage, API keys, the release endpoint. |

Alran Code never talks to a model provider on the user's behalf through Ottili except via the
gateway, and never meters anything itself. The gateway is the one place that decides whether a
request may run and what it costs (see `docs/MODELS.md`).

## Request path of a model call

```
alran (TUI / exec)
  └─ model resolver (packages/local-runtime-v2/src/service/model-system)
       ├─ provider "alran"  → Ottili AI Gateway  POST /v1/chat/completions
       │     Authorization: Bearer <Platform session id | sk-ottili-… key>
       │     x-ottili-company: <company id>   x-ottili-project: <project id>
       │     → credit rule, hold on the wallet, upstream (Werk; OpenRouter for Claude), settle
       └─ bring-your-own-key providers → the provider's own API, directly (not metered by Ottili)
```

There is no silent fallback from the gateway to a direct provider: if the gateway is unreachable the
call fails with exit code 4 and says so.

## The agent engine

`packages/agent-core/src/engine` runs a turn: ask the model, run the tool calls of its answer, ask
again. `pi-turn-runner` around it connects sessions, hooks, compaction and providers. There is one
way of working for all models, large or small, and four rules behind it:

- **Few requests.** Every step sends the whole conversation again. All calls of one answer are
  accepted at once. Calls that only read run side by side (at most 8), everything else runs alone and
  in the order of the answer, so the result is the one of running them one after another. Whether a
  `bash` command only reads is decided by `isKnownSafeCommand` from `@alran/permission`; in doubt it
  runs alone.
- **Nothing in the request that is not needed.** Tools for goals, background tasks, other sessions and
  website releases are offered once a message gives an occasion for them
  (`assembly/tool-occasions.ts`). They are added at the end of the list, stay there for the turn, and
  can be called all the time.
- **What was sent stays as it was**, because providers reuse a prompt only up to the first difference.
  The system prompt goes from the general to the particular: rules, skills, memory, then the
  environment. `cache-markers.ts` places the markers for providers that need them (Claude, directly or
  behind a gateway). Requests to all other providers contain no markers.
- **Help comes when it is needed.** A rule in the system prompt costs every request and is forgotten
  when it matters. So the system prompt is short, and the result of a call that went wrong says what
  to do: which arguments the tool takes, which tools there are, the passage of the file that an `edit`
  probably meant, and a remark when the same call gave the same result three times or one tool failed
  three times in a row (`stuck-hints.ts`). A strong model rarely sees any of this and pays nothing for
  it; a weak one needs it. These remarks only add text. They never block a call. A failed `edit` shows
  the new text if the file has it already, a path that is not there names the file that was probably
  meant (`path-hints.ts`, workspace only), and `read` of a directory lists it.
- **A call whose meaning is clear is run.** Where a call would be rejected only for its form, it is
  taken as meant (`argument-help.ts`): the usual name of the tool elsewhere (`Read`, `read_file`), the
  name another tool uses for a required argument, `"20"` for a number, a list written as JSON text,
  `null` for what was left out. The tool gets its real name before permission rules and history see
  the call. A `grep` pattern that is no regular expression is searched as plain text, and the result
  says so.
- **A call that breaks off is not run.** Stream parsers make the best of half an argument text, so a
  cut `bash` command or `write` would run as far as it got. The engine reads the text itself and
  refuses it when it does not end properly.
- **Two mistakes that fail nothing are caught as well.** When the model wants to finish and no program
  has run since its last change to code, it is asked once per turn to check the change or to say that it
  is unchecked (`runner/finish-check.ts`). Changes by `bash` count as far as the command shows them
  (`describeShellEffects`), Git commands that put other code in place included; documents do not. Any
  program that is not known to be harmless counts as a check, whether or not it has to do with the
  change, and a script that changes files on its own is not recognized. Of the other tools only
  browsers, the `verifier` subagent, and MCP tools named after tests or builds count, and only when they
  succeeded. And `write` does not replace an existing file that the session has not seen completely in
  its present form (`file-knowledge.ts`); the refusal names the next step. Only text shown by `read` or
  a command counts as seen, and nothing in a file over 16 MiB does.
- **A change that breaks the syntax is reported at once**, in the result of the `edit` or `write` that
  did it (`syntax-check.ts`). Node.js checks JavaScript, TypeScript and JSON itself; Python, shell, PHP
  and Go are checked by `python3`, `bash`, `php` and `gofmt` where they are installed. These only parse,
  they run nothing. The change is kept. Files that did not parse before, JSX, and other languages are
  left alone.
- **A tool call that arrives as text is run.** Some servers for open models hand the model's own notation
  through instead of translating it (`written-tool-calls.ts`: the notations of Hermes and Qwen, and `<invoke>`). It is taken only at
  the end of an answer, outside of code blocks, and when it names a tool of the request. It then goes
  through the same permission check as every other call.
- **The same long result is not sent twice.** When a call that only reads returns exactly what is still
  in the last part of the conversation, the result points there (`repeated-results.ts`). Asking once more
  gives the full text, and so does compaction, because the first copy is gone then.

## Account commands

`packages/tui/src/cli/account-commands.ts` implements `alran auth`, `alran config`, `alran models`,
`alran usage` and `alran billing`. They read and write the same files the runtime uses
(`packages/config/src/platform-session.ts`), call the Platform for identity, companies and projects,
and the gateway's `GET /v1/credits` for prices, pools and spend. Exit codes: 0 ok, 1 error,
2 sign-in needed, 3 rate limited, 4 unreachable, 5 the credit does not allow it. Details in
`docs/AUTH.md`.

## Data on disk

Everything lives in the data directory, `~/.alran` (override: `ALRAN_DATA_DIR`): `config.yaml`
(settings, an API key if one was pasted), `auth/platform/<env>/platform-session.json` (the Platform
session, 0600 in a 0700 directory), `auth/platform/account.json` (selected project per company), session
history, Plugins (`plugins/`), the weekly update-check stamp.

## Gates

`pnpm verify` runs, among others: the typecheck, `check:source` (the published file inventory),
`lint:brand` (no upstream name or host outside the legal attribution files),
`license-check` (legal files complete, dependency licenses allowed) and `test:gates`.

# Source boundaries

`TUI / exec / ACP → CliService → local Applications → Session / Turn / Agent services → Pi / model providers / local tools`.

- `packages/tui` owns terminal interaction and the headless and ACP adapters.
- `packages/local-runtime-v2/src/local` is the in-process product entry point. Session query views and queue contracts derive from local service types and converters.
- `packages/local-runtime-v2/src/application` handles sessions, queues, and interactions. It does not instantiate DesktopService, an HTTP front door, or cloud handoff services.
- `packages/protocol/src/local.ts` contains CLI data structures; `runtime.ts` contains agent configuration and events. Neither includes RPC envelopes, service routing, authentication headers, or an IDL generation chain. Some numeric enums preserve compatibility with existing saved sessions.
- `packages/local-runtime` supplies reused host facilities such as databases, file tools, permissions, and storage. Historical readers only read old session files; they do not proxy to a daemon or fall back to a legacy executor.
- `third_party/pi-mono` supplies agent, model-protocol, and terminal infrastructure. `third_party/sandbox-runtime` retains the actual sandbox fork, native helpers, and corresponding source.

`@alran/*` names identify private workspace packages in this repository. The build resolves their source directly rather than downloading them from an internal registry. These packages are not independently published npm APIs.

The unused `@alran/team` cycle engine is excluded from this projection. TUI delegation uses the current runtime task services. Legacy queue, lock-owner and run-location files retain only the types consumed by shared adapters; V2 owns their execution and persistence.

`release/public-source.json` explicitly lists delivered files. `check:source` checks that inventory, canonical root license text, internal addresses, retired modules, obvious credentials, and workspace exports. `check:standalone` separately checks the actual build dependency graph. New files require explicit inventory updates; absence from the bundle alone does not make source suitable for publication.

## Managed capabilities and tool integration

The TUI continues to use the same runtime through local applications and services. Alran OAuth Core manages profile credentials, refresh, and logout. alran-tools-host provides short-lived access tokens to tool subprocesses through a local lease broker. Official plugins, connectors, accounts, and search use their public service clients without restoring DesktopService or an HTTP front door.

Headless model overrides are passed to a read-only account-state check so authentication requirements follow the model selected for that run. The check does not change global configuration or the session model; execution still uses the existing model resolver, permissions, and tools.

### Installed Ottili Apps

The local MCP service projects permitted `ai_tool` contributions from the authenticated Ottili Platform into Alran's normal runtime tool catalogue. The first client surface is `one.hq`, matching the App Library's current AI-tool product contract. Discovery is company-scoped and refreshed for each turn. The tool is paired with an `action` from the same app installation and version; only `effect_class: read` is exposed until an app-specific interactive approval path exists for drafts and mutations.

Execution stays inside the host process. Alran re-reads the current contribution model before each call, then posts `action.invoke` to the Platform App Bridge. The Platform remains responsible for installation state, current grants, action input validation, and app-service egress. Alran never calls an app's declared service URL directly, and the saved Platform session id is sent only in the host-side `x-ottili-session` header. Bridge redirects are refused. Missing sessions, disabled apps, revoked permissions and discovery failures fail closed without taking ordinary MCP tools offline.

The `ai_tool.required_permissions` list must be covered by the paired action's `required_permissions`, because the action bridge rechecks the latter when executing. Until the Platform exposes a server-authoritative conversation-classification gate, Alran only exposes tools whose publisher-declared `data_classes` are entirely within the explicit low-risk allowlist `public` and `operational`. Missing, unknown and all other classes (including `business_contact`, `customer_content`, `personal_data`, `special_category`, `company_confidential` and `secret`) fail closed. Publisher data classes remain untrusted claims, not evidence that the underlying action reads only those classes; this bounded allowlist limits the exposure surface but does not replace the required Platform-side enforcement. The Platform follow-up is tracked in [Ottili Platform #18](https://github.com/Ottili-ONE/ottili-platform/issues/18). Non-read effects, Platform-registered actions, LD3-specific product surfaces and broader data-class support remain follow-up work.

The public distribution configures production regional services only. Non-production environments retained in shared types use reserved `.example.invalid` placeholders. The public CLI rejects internal environment switches and provides no default connection to internal services.
