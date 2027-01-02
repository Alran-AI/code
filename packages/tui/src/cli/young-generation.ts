import { PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';

/** New space of this size collects often enough to cost nothing measurable. */
export const YOUNG_GENERATION_LIMIT_BYTES = 32 * 1024 * 1024;

export interface YoungGenerationRuntime {
  readonly execArgv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** Calls `listener` after garbage collections; returns how to stop. */
  readonly onGarbageCollection: (listener: () => void) => () => void;
  readonly newSpaceBytes: () => number;
  readonly setFlag: (flag: string) => void;
}

const nodeRuntime = (): YoungGenerationRuntime => ({
  execArgv: process.execArgv,
  env: process.env,
  onGarbageCollection: (listener) => {
    const observer = new PerformanceObserver(listener);
    observer.observe({ entryTypes: ['gc'] });
    return () => observer.disconnect();
  },
  newSpaceBytes: () =>
    v8.getHeapSpaceStatistics().find((space) => space.space_name === 'new_space')?.space_size ?? 0,
  setFlag: (flag) => v8.setFlagsFromString(flag),
});

/**
 * Stops V8 from growing the space for new objects beyond 32 MB.
 *
 * On Node 24 it grew to 128 MB while most of it stayed empty; stopping at 32 MB saved about 80 MB
 * per process at the same CPU time. `--max-semi-space-size` says the same, but only as a start
 * option, which a `#!/usr/bin/env node` script cannot pass everywhere. The growth factor is read
 * each time the space would grow, so it still takes effect here. Whoever sets a semi space option
 * themselves keeps it.
 */
export function limitYoungGeneration(runtime: YoungGenerationRuntime = nodeRuntime()): void {
  const chosen = [...runtime.execArgv, runtime.env.NODE_OPTIONS ?? ''];
  if (chosen.some((option) => /semi[-_]space/u.test(option))) return;
  const stop = runtime.onGarbageCollection(() => {
    if (runtime.newSpaceBytes() < YOUNG_GENERATION_LIMIT_BYTES) return;
    runtime.setFlag('--semi-space-growth-factor=1');
    stop();
  });
}
