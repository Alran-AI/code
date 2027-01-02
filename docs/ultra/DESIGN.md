# Ultra 2: design

Ultra is the mode of Alran Code for work that is too big for one agent. Cheap workers deliver
reliable results because the intelligence sits in the plan, the contract and the proof. This file
describes how it is built. What it must achieve is the product brief; how to use it is in
[`docs/ultra.md`](../ultra.md).

## 1. The one idea

**A run is an append-only event log. Everything else is derived from it.**

```text
 CLI / TUI ──inbox files──▶ Supervisor (one process per run, only writer of the log)
     ▲                        │  1 state   = fold(events)          pure
     │ reads the log          │  2 actions = policy.decide(state)  pure
     └────────────────────────│  3 admit   = governor(state, act)  pure
                              │  4 effect  : intent → do → result  through ports
                              └─ 5 nothing to do? rest until a wake event
```

The engine knows nothing about planners or workers. It runs *actions* that a *policy* asks for,
exactly once, inside the limits, across crashes. Contract, tree, review and retry ladder are policies
on top. That keeps every hard guarantee in a small part that can be tested without a model.

## 2. Components

| Part | Where | Job |
|---|---|---|
| Log, fold | `packages/ultra/src/engine` | JSONL with sequence numbers, torn-tail repair, single writer |
| Effects | same | Intent before, result after, `recover` for everything in between |
| Governor | same | One budget and rate limiter for all roles; endpoint health; reserve |
| Supervisor loop | same | Decide, admit, run, rest |
| Contract, judge, tree, ladder, review | `packages/ultra/src/policy` | Pure decisions over the state |
| Node adapters | `packages/ultra/src/node` | Files, git worktrees, processes, sandbox, model gateway |
| CLI, board | `packages/tui` | Presentation only. The core never assumes a terminal |

Ports (all replaceable by fakes): `Clock`, `Waker`, `LogStore`, `Workspace`, `AgentRunner`,
`CheckRunner`, `Integrator`, `EndpointProbe`.

`Workspace` is `create · run · snapshot · fork · destroy`. Git worktrees implement it today. Ottili
Cloud computers can implement it later without a change above the port.

## 3. State on disk

```text
.alran/ultra/<run-id>/
  events.jsonl      the truth
  lease.json        who drives the run: pid, process start time, boot id
  inbox/            steer, ask, answer, pause, resume, stop, limits: one file each, written by rename
  effects/<key>/    result.json written by the executor itself, plus full logs
  report.md         the readable result, generated from the log at the end
```

Refs: `ultra/<run-id>` is the branch the human merges and only ever points at `green`.
`refs/alran-ultra/<run-id>/…` holds integration, green and leaf snapshots, so they never clutter the
branch list and cannot collide with it.

## 4. Data flow of one leaf

1. The planner adds a leaf: goal, criteria, scope, interfaces, decisions, proof.
2. A worker runs in its own workspace and ends with a structured handoff.
3. The machine snapshots the workspace, checks the scope and runs the checks **in a clean workspace
   made from that snapshot**. What the worker left lying around, or says, does not count.
4. Reviewers chosen by risk look at it. A finding counts when it is reproduced.
5. The merge queue merges with `git merge-tree` and a compare-and-swap ref update. No checkout, so a
   crash cannot leave a half merge.
6. Everything that held before is checked on the merged commit, together with the proof of the new
   part. Only then does `green` move to it.
7. The planner reads the handoff and may change the tree.

### The living tree

The plan is a tree. An **area** has a planner, a **leaf** has a worker (`policy/plan.ts`,
`policy/tree.ts`). A planner may turn a part of its area into an area with a planner of its own.

- A planner answers with a *change* to its own area: new tasks, tasks to drop, decisions. It cannot
  touch other areas. A machine checks the answer (ids, dependencies, circles, criteria that nobody
  completes) and sends it back with the reason if it does not fit.
- All new work starts from `green`, the last commit that was proven together. A leaf that waited
  takes the newest `green` when a worker is free, not when it was planned.
- One merge line. A conflict or a red check sends the task, not the tree, back: a worker fits the
  proven work into the new `green`. After three clashes the planner has to cut differently.
- Handoffs, decisions and stuck tasks are news for the planner of the area. It is asked when the
  news matters (something is stuck, nothing is left to do) or when enough of it has piled up.
- An area that gets three answers without a single merge is stuck and reported to the area above.
- Without a usable plan the whole goal becomes one leaf: a small goal does not need a planner.
- After the last merge the acceptance runs on `green`. What it finds goes back to the root planner.

### When it gets hard

The same attempt is never repeated (`policy/ladder.ts`). Each step is taken only when the one before failed:

1. **Repair**: the exact failure goes back into the same workspace, at most twice, and only once for
   the same failure.
2. **Is the check wrong?** When the same check of the judge fails again, an arbiter compares it with
   the criterion. The judge corrects a wrong check; the commit is examined again.
3. **Fresh start** with a record of what failed.
4. **Race**: two workers side by side, one of them told to take another way. The first proven result
   counts, the other one stops.
5. **Step back** (`policy/rethink.ts`): an agent that was not involved goes through the numbered
   statements everybody was given and looks for the one that is not true. It has to name commands
   that show it. A machine runs them on `green`; only then the statement is corrected for everybody.
   The judge corrects checks that relied on it, and the planner plans the task again. The request
   and the answers of the user are never corrected. A finished product that is rejected twice goes
   the same way.
6. **Blocked**, with the one question only the user can answer. Independent work goes on until then.

**A stalled leaf stops.** When four attempts in a row turn no machine sub-check green, the leaf is
stuck with that diagnosis, wherever the ladder stands — the rest of the ladder is work for a task
that is not moving. Any green check resets the count, so a leaf that is slowly making progress
keeps the whole ladder, and a leaf that repeats one failure ends after the same four attempts as
before.

**Dependencies.** A workspace is a git worktree, so installed packages are missing. Ignored
`node_modules`, `.venv`, `venv` and `vendor` directories of the project appear in it through a
throwaway overlay: tools can write there, nothing lasts, and nothing of it can enter a commit. This
needs `bwrap`; without it a workspace has no dependencies.

### While it runs

**One reader for all.** The CLI and the TUI read the log, fold it with the same functions as the
supervisor and draw the same `board`. They never write the log. Whoever watches a run also starts its
process again when it is gone; a process that ends every time is reported, not waited for.

**Talking.** A message is a file in the inbox. `steer` takes no short cut to
a worker: it becomes a change of the contract, new or changed criteria get checks, and the plan follows. A
message to a finished run opens it again. `ask` is answered by a model without tools from the log, on
its own slot, so the work never waits for it.

**Plan only.** The run ends as `stopped` with contract and plan in its log. `resume` builds exactly that.
The forecast is the range that earlier runs of this machine needed per criterion
(`ultra/history.jsonl` in the data directory). Without enough of them there is none.

**Waiting (`--when`).** The command is an effect that repeats without a model until it succeeds. The
run starts from the commit that is checked out then. Agents never see the output: it is untrusted.

**Strategies.** Text for a role's instructions, plus globs of files that may change. The globs of the run
hold for every part, also for parts with a strategy of their own.

**Proof afterwards.** `report` and `verify` need nothing but the log and the branch. `verify` lays the
judge's files over a clean copy and runs every command again. What only a reviewer or a person can judge
is listed as such.

## 5. Crashes, resting, limits

**Effects.** An intent without a result is recovered, never blindly repeated: is there a
`result.json`? Adopt it. Is the process still alive? Wait for it. Is the commit with this effect's
trailer already on the ref? Record it. Otherwise run it again. Executors are detached from the
supervisor, so its crash does not kill paid work.

**Updates.** A newer version reads the log of an older one with its own rules. A result it cannot place
is overheard; when that would end the run, the step is done once more. An update in the middle of a run
can cost repeated steps, never the run.

**Landing.** At three quarters of its limit the gateway tells an agent to finish, and its last request
can only be an answer. An agent that is cut off costs everything and says nothing.

**Resting.** When nothing can start, the supervisor computes the set of events that could change
that, and sleeps on it. An endpoint that is down is probed with a request that is not a model call.
Only after a successful probe goes one trial call out.

**Limits.** Every model action reserves its estimate before it starts, so parallel starts cannot
overshoot together. A crashed call is charged at its reservation. A quarter of the budget is only
available to integration, repair and proof. Below the reserve, scope is dropped from `could` upward.
429 and outages are weather: they cool the endpoint down, lower parallelism, and never use up an
attempt of a leaf.

## 6. What is reused

Ultra 1 was merged into `main` on 2026-12-21 (PR #105), so nothing was lost: it is in the history.
Stage 6 replaced its surface and deleted the rest.

| Ultra 1 / Alran Code | Decision |
|---|---|
| Gate detection, scope guard, diff guard (`ci-fix`), secret masking | Reuse. Small, pure, tested |
| `parseBudgetUsd`, usage parsing | Reuse |
| Ledger, run state, runner record | Replace. Three files of truth that can disagree; cost was a flat token estimate |
| Execute, integrate, goal loop | Replace. Fixed rounds; workers run through `spawnSync`, so they block the process and were never really parallel |
| Worktree adapter | Rewrite async behind `Workspace`; keep its lessons (`--no-renames`, literal pathspecs, identity fallback) |
| `alran exec` | Reuse unchanged as the agent runner. The agent loop is not touched |
| Permissions and sandbox | Session rules apply in every worker; Ultra only ever adds restrictions |
| `/goal`, `/rewind`, `link` | Not used. They are tied to one live session |

## 7. Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | State machine over events, not replayed workflow code | The tree changes all the time; replay needs the code to stay the same |
| D2 | One supervisor per run, single writer, others use the inbox | No locks between processes, no lost updates |
| D3 | One file per run, not a database | Readable, copyable, enough for 10⁵ events, no native module |
| D4 | Executors write their own result file | The only way a paid answer survives a supervisor crash |
| D5 | Checks run in a clean copy of the snapshot | Ignored files, edited tools and leftovers cannot fake a pass |
| D6 | Merge without a working tree | Atomic, fast, and safe next to the user's checkout |
| D7 | Contract text travels verbatim | A summary is where goal drift starts |
| D8 | Judge files live outside the worker's workspace and are laid over it at check time | A worker cannot weaken what it cannot reach |
| D9 | Model calls of workers go through a local gateway where the provider allows it | One place for keys, real token counts, rate limits and "no network but the model" |
| D10 | Linux isolation with `bwrap`, macOS with the vendored sandbox runtime; without either, workers run and the proof bundle says "not isolated" | Honest degradation instead of a silent one |
| D11 | Autostart through a systemd user unit, only when the user enables it | Survives reboots, needs no root |
| D12 | Strategies are data (Markdown with front matter) | Users can add and share them without code |
| D13 | The full set of checks runs on every merge | "Affected only" needs a dependency graph that is right in every language; a wrong one moves `green` to a broken commit |
| D14 | `--network` is verified by a probe inside the workers' own sandbox before the first model call; a run that cannot have it is blocked at the start, with the reason named | A machine can have a network its sandbox cannot reach; a silent dead end would spend the whole budget finding out |
