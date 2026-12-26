# Scheduled runs

A schedule starts autonomous work by itself: an [Ultra](ultra.md) goal, or one
headless prompt (`alran exec`), once, every so often, or by a cron expression.
The command line, the TUI, ACP clients and the web all show and change the same
schedules.

```sh
alran schedule add --ultra "Keep the tests green" --cron "0 3 * * 1-5" --budget 5
alran schedule add --prompt "Update the changelog" --every 1d --time-limit 20m
alran schedule list
alran schedule history
alran schedule log <run>
```

## What a schedule holds

| Field | Command line | Meaning |
|---|---|---|
| Name | `--name` | Default: the first line of the text |
| Folder | `--cwd` | Default: the current folder. Ultra needs a git repository with a commit |
| What runs | `--ultra <goal>` or `--prompt <text>` | An Ultra run, or one turn of `alran exec` |
| Model | `--model <provider/model>` | Ultra: the worker model. Default: your default model |
| Budget | `--budget <usd>` | Ultra only: the most one run may cost |
| Time limit | `--time-limit 30m` | Ultra: the deadline. Prompt: the timeout of the turn |
| Permission | `--permission smart\|full` | Prompts only |
| Ultra choices | `--plan-only`, `--network` | As for `alran ultra` |
| When | `--at`, `--every`, `--cron` | One of the three |
| Time zone | `--timezone Europe/Berlin` | Default: that of this machine |
| If missed | `--missed skip\|run-once` | Default: `run-once` for `--at`, else `skip` |
| Overlap | `--overlap` | Start even while the run before is going |
| Failures | `--max-failures 3` | Failures in a row after which the schedule pauses itself |

A prompt run needs a time limit: `alran exec` cannot be held to a budget. An
Ultra run needs a budget or a time limit; without `--budget` Ultra's own default
of $5 applies.

## When

- `--at "2026-12-27 09:00"` (in the time zone), an ISO time with offset, or `+2h`.
- `--every 30m`, `2h`, `1d`: at least one minute, counted in real time from the
  moment it was set.
- `--cron "minute hour day month weekday"`, with names (`mon-fri`, `jan`), lists,
  ranges, steps, and `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. When
  both day and weekday are restricted, either one is enough.

### Daylight saving

- A time the clock skips in spring runs after the jump, shifted by what was
  skipped: a daily 02:30 runs at 03:30 that day. An expression with `*` hours
  simply goes on.
- A time the clock shows twice in autumn runs once, the first time. An expression
  with `*` hours runs through both, because real hours pass.
- Intervals are not affected.

## The background scheduler

One small process per user looks at the clock every five seconds. It needs no
terminal and no browser.

```sh
alran schedule daemon start | stop | status | logs
alran schedule daemon run          # in this terminal
alran schedule autostart on | off  # systemd user unit alran-scheduler.service
```

It starts by itself when a schedule is created, enabled or run (`--no-daemon`
leaves it off), and when `alran web` starts while schedules are waiting. It does
**not** start by itself after a restart of the machine: use `autostart on`, which
needs Linux with systemd. A systemd service does not see the environment of your
shell, so API keys have to be in the Alran configuration.

Stopping the scheduler does not stop runs that are under way: each has a process
of its own.

**Missed times.** A due time more than five minutes late was missed. `skip` notes
it in the history; `run-once` starts one run, however many times were missed.
Times that pass while a schedule is paused are never made up for.

## Safety

- **One start per due time.** The next due time is stored in the same locked step
  that records the run, so several processes, or a restart, cannot start it twice.
  If the machine stops between claiming and starting, the run is recorded as
  failed and is **not** started again.
- **No overlap** of runs of one schedule unless `--overlap` says so.
- **At most two** scheduled runs work at once; `alran schedule config --max-parallel <1-16>`.
  Further runs wait.
- **Pausing after failures.** After three failed or timed-out runs in a row (or
  `--max-failures`) the schedule pauses itself and says why. `enable` starts the
  count anew.
- **Limits.** Every run has a budget or a time limit. A prompt run that goes on a
  minute beyond its limit is ended from outside.
- **Permission.** Prompt runs use `smart` unless you choose `full`. In `smart`,
  anything that would need a person is refused, because nobody is there. `full`
  lets the run do anything you can do: use it only for folders and prompts you
  trust with that. Ultra runs are isolated by Ultra itself (see
  [Ultra, Safety](ultra.md#safety)); on a machine without `bwrap` they are not
  isolated, and nobody is watching.
- **Slow folders.** The scheduler itself never touches a project folder; only the
  process of that run does.

## Runs

`alran schedule history` shows each run with its status, start, duration, cost and
where the result is: the branch or id of an Ultra run, or the session of a prompt
(`alran --session <id>`). `alran schedule log <run>` shows what happened,
`alran schedule cancel <run>` stops one that waits or works. The last 100 runs of
each schedule are kept.

The cost of an Ultra run is what Ultra counts. The cost of a prompt run is known
only for your own providers whose models have a `cost` in the configuration (or
are local or `:free`); otherwise it is shown as `-`.

A paused Ultra run (`alran ultra pause`) is recorded as cancelled and no longer
watched; go on with `alran ultra resume <id>`.

## Ask Alran

You can also just say it: "run the tests every night at three and fix what
fails". The built-in `scheduled-runs` skill has the agent settle what runs, when
and with which limit, and then call `alran schedule add`, which goes through your
command approval like any other command. In a scheduled prompt run, `alran
schedule` refuses to create, change or start schedules. That is a guard, not a
sandbox: a run with full access could get around it. The workers of an Ultra run
have a data directory of their own, so schedules made there are not yours.

## In the TUI

`/schedule` opens the list: `n` new, `enter` details, `r` run now, `p` pause or
enable, `e` edit, `h` history and logs, `d` delete. Also `/schedule new`,
`/schedule list`, `/schedule history [name]` and
`/schedule run|pause|enable|delete <name>`.

## In the web

The Schedules page of [`alran web`](web.md) does the same. "Start later" in the
new-run dialog makes a one-time schedule.

## For ACP clients

`alran acp` lists these among its extension methods:

| Method | Parameters | Answer |
|---|---|---|
| `alran/schedule/list` | | `{ schedules, settings, daemon }` |
| `alran/schedule/get` | `id` | `{ schedule, runs }` |
| `alran/schedule/create` | `schedule` | `{ schedule }` |
| `alran/schedule/update` | `id`, `changes` | `{ schedule }` |
| `alran/schedule/set_enabled` | `id`, `enabled` | `{ schedule }` |
| `alran/schedule/delete` | `id`, `force?` | `{ deleted }` |
| `alran/schedule/run` | `id` | `{ run }` |
| `alran/schedule/history` | `id?`, `limit?` | `{ runs }` |
| `alran/schedule/log` | `runId` | `{ run, log }` |
| `alran/schedule/cancel` | `runId` | `{ run }` |
| `alran/schedule/configure` | `maxParallel` | `{ settings }` |

`schedule` and `changes` have the fields `name`, `cwd`, `kind` (`ultra` or
`prompt`), `text`, `model`, `budgetUsd`, `timeLimit`, `permission`, `planOnly`,
`network`, `at` / `every` / `cron`, `timezone`, `missed`, `overlap`,
`maxFailures` and `enabled`. In `changes`, `null` takes `model`, `budgetUsd` or
`timeLimit` away. A mistake is an invalid-params error whose `data.details` says
what is wrong.

## Where things are

`<data dir>/schedule/` holds `schedules.json`, one record and one log per run
under `runs/`, and the pid file and log of the scheduler. The files are readable
only by you. How it is built: the `@alran/schedule` package in
`packages/schedule`.
