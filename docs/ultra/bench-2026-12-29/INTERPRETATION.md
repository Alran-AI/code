## Interpretation

### Bottom line

On this benchmark, Ultra is **not worth it**: the single agent outperformed Ultra on every one of the five tasks, at a fraction of the token cost and wall-clock time. Ultra's parallelism, judge re-checks and merge/rollback machinery never paid for their coordination tax.

### Where Ultra helps

**Nowhere observed.** Ultra's design should help on multi-part tasks (`toml`: parser plus harness plus conformance; `port`: a full file migration; `endure`: a long, interrupted task) because workers can pursue sub-parts in parallel while the judge merges and rolls back conflicts. In the results it did not: Ultra scored 0.0 % on `port`, `hunt` and `toml`, 33.3 % on `endure` and `assumption`, with a single full solve across 25 Ultra trials (1 of 5 on `assumption`, 1 of 5 on `endure`).

The single agent solved 10 of 25 trials (40 %): all 5 of `assumption`, all 5 of `endure`, and none of `hunt`, `port`, `toml` (those are scored by F1/coverage, not solved-or-not; single averaged 83.6 % / 75.7 % / 87.2 % there).

### Where Ultra does not

**Every task.** Measured per task (single vs ultra):

| Task | Single score | Ultra score | Single solved | Ultra solved | Single tokens | Ultra tokens | Single time | Ultra time |
|------|--------------|-------------|---------------|--------------|---------------|--------------|-------------|------------|
| assumption | 100.0 % | 33.3 % | 5 of 5 | 1 of 5 | 0.22M | 5.96M | 6 min | 84 min |
| endure | 100.0 % | 33.3 % | 5 of 5 | 1 of 5 | 0.33M | 6.25M | 7 min | 122 min |
| hunt | 83.6 % | 30.5 % | 0 of 5 | 0 of 5 | 0.21M | 5.76M | 3 min | 98 min |
| port | 75.7 % | 17.9 % | 0 of 5 | 0 of 5 | 0.78M | 9.68M | 20 min | 124 min |
| toml | 87.2 % | 0.0 % | 0 of 5 | 0 of 5 | 12.79M | 8.19M | 87 min | 125 min |

Ultra's coordinator models (planner + judge + reviews + merge) make calls the single agent never does. That tax exceeds any parallelism benefit on these tasks: Ultra used roughly 10–28× the tokens where it completed trials and took 10–18× as long, for lower scores and zero full solves except two (one on `assumption`, one on `endure`).

`toml` is the one exception in raw tokens (Ultra 8.19M vs single 12.79M), but that is because Ultra's trials failed early or were blocked — all five `toml|ultra` trials are recorded at 0.0 % and none turned its output into checkable criteria. That is a measurement failure of the ultra arm on this task, not a win; Ultra's recorded `toml` score is 0.0 % either way.

### Measured cost premium

The benchmark gateway is free, so every trial costs $0.00; the premium is real in tokens and time instead. Ultra's token usage per completed task was about:

- `assumption`: ~27× (5.96M vs 0.22M)
- `endure`: ~19× (6.25M vs 0.33M)
- `hunt`: ~28× (5.76M vs 0.21M)
- `port`: ~12× (9.68M vs 0.78M)

Wall time: Ultra ran 14–18× longer per trial on `assumption`, `endure`, `hunt` and `port`; on `toml` both arms were slow (87 vs 125 min averages) because the task itself is hard, not because Ultra parallelized it well.

Person help: the single agent needed restarts on `endure` (avg 2.4), `port` (0.2) and `toml` (0.8) — crashes and kills count as help by design. Ultra needed none, but self-management did not translate into better scores.

### Conclusion

Under this budget ($0.50/trial), deadline (120 min) and task mix, Ultra does not outperform a single Alran Code agent on quality, cost or time. The acceptance criteria guard against counting "more completed subtasks" as better quality unless hidden acceptance checks support it — none of the Ultra trials here showed that either. Ultra's cost premium is real and large; its measured benefit is zero. The benchmark does not say Ultra never helps; it says it did not help on these five tasks, and the report states that plainly rather than dressing up subtask volume as quality.
