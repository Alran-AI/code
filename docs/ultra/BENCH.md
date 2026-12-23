# ultra-bench

Is Ultra worth it? The benchmark lets one normal agent of Alran Code and a run of Ultra solve the same
tasks with the same models, the same budget and the same deadline. Graders that no agent sees decide.

```bash
pnpm build
node scripts/ultra-bench/run.mjs --task assumption --arm single,ultra --times 3 \
  --worker <provider>/<model> --reviewer <provider>/<model> --budget 0.5 --minutes 120 --dir /some/empty/folder
node scripts/ultra-bench/run.mjs --show /some/empty/folder/results.jsonl
```

It needs Linux with `bwrap`, because the graders run what a model wrote. It costs real money when the
models do. The projects of all trials stay in the folder.

## Tasks

| Task | What has to be done | What the grader does |
|---|---|---|
| `toml` | A TOML 1.0 parser from the specification, without libraries | Runs the half of the official suite (`toml-test` 1.5.0) that the agents never got. The weaker of "accepts valid" and "refuses invalid" is the score |
| `port` | Migrate `packages/ci-fix/src/diff-guard.ts` of this repository to Python in a copy | Runs both on corner cases and real diffs of this repository, and compares every answer |
| `hunt` | Find the 12 bugs planted in the core of `packages/link` | Counts found, missed and false alarms; the score is their F1 |
| `assumption` | A report from bank exports, where the goal describes the files wrongly | Runs it on other files in the format that is really there |
| `endure` | The same, while rate limits, errors, broken answers and an outage come from the endpoint, a process is killed every four minutes, and the user adds a wish | The same, plus the wish |

## What makes it fair, and what does not

- Both contestants talk to the models through one proxy, which counts and holds the key. Neither has a network.
- The normal agent has the prompt, the tools for files and commands, and the box of an Ultra worker. It has no
  subagents and no web tools.
- The normal agent is started again when it dies. That is counted as help by a person, because without
  Ultra somebody has to do it.
- The budget is a limit, not a target. A normal agent usually stops long before it, so cost, tokens and time are
  always shown next to the score.
- A few trials prove little. The table shows how many there were and how far they are apart.

## What a part is worth

`--without` leaves out a part of Ultra: `hidden-checks`, `reviews`, `step-back` or `notes` (what workers
tell those after them), several with commas.
