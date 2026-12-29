# Ultra

Ultra is for work that is too big for one agent: a whole application, a migration, a hunt for bugs.
You give it a goal. It hands back a branch in which every point of the goal is proven, or says which
points are not and why.

```bash
alran ultra "Build a household budget program for the command line"
```

Your branch, `main` and every remote stay as they are. The result is the branch `ultra/<run-id>`, and
you decide about the merge.

## What happens

1. **Contract.** Ultra turns the goal into numbered criteria and asks what only you can answer, once,
   at the start. With `--yes` it takes its own suggestions and writes them down as decisions.
2. **Checks first.** One agent writes the checks before anything is built, another looks for mistakes
   in them. Builders never see most of them.
3. **Plan and build.** The work is divided into small tasks. Each one is built in its own git worktree,
   in parallel where that is possible, checked in a clean copy, reviewed by another model and only then
   merged. When no other model is available, the same model reviews, and the board and the log then say
   `self-review, not independent` instead of claiming another model. When a task fails, or shows that an
   assumption was wrong, the plan changes.
4. **Acceptance.** At the end others use the product like a user, and compare it with your words.

A run works in the background. Closing the terminal, a crash or a rate limit do not end it. It ends when
it is finished, when a limit is reached, when it is truly blocked, or when you stop it.

## Commands

| Command | What it does |
|---|---|
| `alran ultra "<goal>"` | Starts a run and shows the board. Ctrl+C leaves the board, the run goes on |
| `alran ultra plan "<goal>"` | Contract and plan only, with a forecast from earlier runs. `resume` then builds it |
| `alran ultra status [run]` | Where the runs stand. `--json` for programs |
| `alran ultra watch [run]` | The board until the run is over |
| `alran ultra ask "<question>"` | A model answers from the log; the work goes on meanwhile |
| `alran ultra steer "<text>"` | Adds or changes something, at any time, also after the end |
| `alran ultra pause`, `resume`, `stop` | `resume` also takes a new `--budget` and `--deadline` |
| `alran ultra report [run]` | Result, proof, decisions, open points, cost |
| `alran ultra verify [run]` | Repeats every repeatable proof on a clean copy, without a model |
| `alran ultra strategies` | The kinds of work Ultra knows |
| `alran ultra autostart on` | Unfinished runs go on by themselves after a restart (Linux with systemd) |

Without a run id, a command means the run of the current project. In the TUI, `/ultra` does the same
with the same runs: `/ultra <goal>`, `/ultra`, `/ultra plan`, `ask`, `steer`, `pause`, `resume`, `stop`
and `report`.

### Options of a start

| Option | Meaning |
|---|---|
| `--budget 5` | The most it may cost, in dollars. A quarter is kept back for checking and repairing |
| `--deadline 24h` | `90m`, `24h`, `2d` or a date |
| `--workers auto` | How many agents may work at once. Memory, processors and rate limits may allow fewer |
| `--strategy build` | The kind of work; the planner may choose another one for single tasks |
| `--when "<command>"` | Waits without a model until the command succeeds, then starts from the state of then |
| `--worker`, `--reviewer` | Models as `<provider>/<model>`, several with commas |
| `--network` | Lets workers and checks use the network. It is off otherwise. At the start, one probe checks that the sandbox can really reach the network; a run that cannot stops at once, with the reason named |
| `--yes`, `--detach`, `--screen-reader` | Ask nothing; do not watch; full sentences instead of a board |

## The board

```text
Ultra  invoice-import                    7 of 11 proven    $1.84 of $5    3h 12m
Now    Reading credit notes · second attempt after: a rounding error
Proof  7 of 11 checks pass, with 3 parts put together
Models local/claude-opus-4-6
       local/gpt-5.6-terra
Next   Bank export
       The full check of the finished product
You    Nothing needed
```

It counts proven criteria, not finished tasks: a criterion is proven when its check passes on the
merged result. The Models lines name the models the workers used, so runs can be compared afterwards
by what they cost and what they proved. The last line says whether you have to do something.
The report's cost table names the model of every role.

## Models

Ultra uses your default model unless you name others. It needs providers of the type
`openai-completions` in `config.yaml` (`custom_provider`), because the calls of all workers go through
one local gateway that counts tokens, holds the key and keeps the limits. A cheap model for `--worker`
and a different, stronger one for `--reviewer` is a good start: two models rarely make the same mistake.

## Strategies

A strategy adds instructions for one kind of work, and can limit which files may change. Write your own
as Markdown in `.alran/strategies/<name>.md` in the project, or in `strategies/` in Alran's data folder
for all projects. One with the name of a built-in strategy replaces it.

```markdown
---
name: translate
description: texts are translated, code stays as it is
writes: locales/**
---
## Work
Keep placeholders such as {name}.
## Review
Read the translation without the original. Does it sound natural?
```

The sections are `Contract`, `Checks`, `Plan`, `Work` and `Review`; all of them are optional.

## Safety

- The rules of your session apply in every worker, and no agent can loosen them.
- Workers cannot push, publish or deploy. On Linux with `bwrap` they see only their own copy and have no
  network but the model. Where no sandbox exists, the report says "not isolated".
- `--network` is asked of the machine, and the machine may not be able to give it. Before the first
  model call is paid for, a probe resolves a name and opens a connection inside the same sandbox the
  workers use. A run that cannot have the network it was asked for ends at the start, blocked, with the
  reason named in the board and the report, instead of spending its budget on a dead end.
- Keys never reach a worker, and secrets are masked in the log.
- Limits hold across crashes: what a call may cost is reserved before it starts.
- The budget counts what the provider reports, else the `cost` of the model in your config (dollars per
  million tokens). A model whose name ends in `:free` or that runs on this machine costs nothing. When
  nobody knows the price, Ultra says so at the start and counts $5 in and $25 out per million tokens.
- What a run learns about your project is proposed in the report. It never writes it into your
  instruction files.

## Where things are

`.alran/ultra/<run-id>/` holds the log (`events.jsonl`), the report (`report.md`) and the full output of
every step. Git ignores the folder. How it is built: [ultra/DESIGN.md](ultra/DESIGN.md).
