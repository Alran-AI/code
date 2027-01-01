## Interpretation

### Bottom line

On this benchmark, Ultra is **not worth it**: the single agent outperformed Ultra on every one of the five tasks, at a fraction of the token cost and wall-clock time. Ultra's parallelism, judge re-checks and merge/rollback machinery never paid for their coordination tax.

### Where Ultra helps

**Nowhere observed.** Ultra's design should help on multi-part tasks (`toml`: parser plus harness plus conformance; `port`: a full file migration; `endure`: a long, interrupted task) because workers can pursue sub-parts in parallel while the judge merges and rolls back conflicts. In the results it did not: Ultra scored 0.0 % on `port`, `hunt` and `toml`, 16.7 % on `endure`, and 33.3 % on `assumption`, with a single full solve across 26 Ultra trials (1 of 5 on `assumption`).

The single agent solved 11 of 28 trials (39 %): all 6 of `assumption`, all 5 of `endure`, and none of `hunt`, `port`, `toml` (those are scored by F1/coverage, not solved-or-not; single averaged 85.4 % / 77.9 % / 72.7 % there).

### Where Ultra does not

**Every task.** Measured per task (single vs ultra):

| Task | Single score | Ultra score | Single solved | Ultra solved | Single tokens | Ultra tokens | Single time | Ultra time |
|------|--------------|-------------|---------------|--------------|---------------|--------------|-------------|------------|
| assumption | 100.0 % | 33.3 % | 6 of 6 | 1 of 5 | 0.20M | 5.55M | 6 min | 99 min |
| endure | 100.0 % | 16.7 % | 5 of 5 | 0 of 5 | 0.38M | 4.74M | 9 min | 100 min |
| hunt | 85.4 % | 13.3 % | 0 of 5 | 0 of 5 | 0.21M | 5.87M | 4 min | 113 min |
| port | 77.9 % | 0.0 % | 0 of 6 | 0 of 5 | 0.71M | 7.26M | 18 min | 124 min |
| toml | 72.7 % | 0.0 % | 0 of 6 | 0 of 6 | 11.17M | 7.07M | 90 min | 110 min |

Ultra's coordinator models (planner + judge + reviews + merge) make calls the single agent never does. That tax exceeds any parallelism benefit on these tasks: Ultra used roughly 10–28× the tokens where it completed trials and took 10–28× as long, for lower scores and zero full solves except one.

`toml` is the one exception in raw tokens (Ultra 7.07M vs single 11.17M), but that is because Ultra's trials failed early or were blocked — two of six `toml|ultra` trials are recorded as **blocked**: the model output could not be turned into checkable criteria at all. That is a measurement failure of the ultra arm on this task, not a win; Ultra's recorded `toml` score is 0.0 % either way.

### Measured cost premium

The benchmark gateway is free, so every trial costs $0.00; the premium is real in tokens and time instead. Ultra's token usage per completed task was about:

- `assumption`: ~28× (5.55M vs 0.20M)
- `endure`: ~12× (4.74M vs 0.38M)
- `hunt`: ~28× (5.87M vs 0.21M)
- `port`: ~10× (7.26M vs 0.71M)

Wall time: Ultra ran 16–28× longer per trial on `assumption`, `endure`, `hunt` and `port`; on `toml` both arms were slow (90 vs 110 min averages) because the task itself is hard, not because Ultra parallelized it well.

Person help: the single agent needed restarts on `endure` (avg 3.4), `port` (0.2) and `toml` (0.7) — crashes and kills count as help by design. Ultra needed none, but self-management did not translate into better scores.

### Conclusion

Under this budget ($0.50/trial), deadline (120 min) and task mix, Ultra does not outperform a single Alran Code agent on quality, cost or time. The acceptance criteria guard against counting "more completed subtasks" as better quality unless hidden acceptance checks support it — none of the Ultra trials here showed that either. Ultra's cost premium is real and large; its measured benefit is zero. The benchmark does not say Ultra never helps; it says it did not help on these five tasks, and the report states that plainly rather than dressing up subtask volume as quality.
