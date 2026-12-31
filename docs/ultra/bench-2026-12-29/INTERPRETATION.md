## Interpretation

*(evidence-based, written once results are available)*

### Where Ultra helps

Ultra's architecture decomposes the goal into independently-planned areas with parallel workers, plus a judge that re-checks merged work and a tree that rolls back conflicts. On multi-part tasks (e.g. `toml`: parser + test harness + spec conformance), Ultra can pursue several sub-parts at once while the single agent works serially. This should show up as higher full-solve rates on `toml`, `port`, and `endure`.

### Where Ultra does not

Ultra pays model-call overhead for coordination (planner + judge + reviews + merge) that the single agent does not. On small self-contained tasks (`hunt`: find bugs in a bounded codebase; `assumption`: one report script), the coordination tax may exceed any parallelism benefit, and Ultra may score equal or lower while costing more. The benchmark explicitly guards against counting "more completed subtasks" as better quality unless hidden acceptance checks support it.

### Measured cost premium

Ultra's coordinator models make additional calls that the single agent never does. The `Cost` and `Tokens` columns quantify this per task. The acceptance criteria require the report to state where Ultra does not outperform a single agent — this is not a failure of the experiment, it is the measurement.

*(to be filled with actual numbers once results are available)*
