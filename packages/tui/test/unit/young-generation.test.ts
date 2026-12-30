import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import {
  limitYoungGeneration,
  YOUNG_GENERATION_LIMIT_BYTES,
  type YoungGenerationRuntime,
} from '../../src/cli/young-generation.js';

function fakeRuntime(options: { execArgv?: string[]; NODE_OPTIONS?: string } = {}) {
  const state = { bytes: 0, flags: [] as string[], listener: undefined as (() => void) | undefined };
  const runtime: YoungGenerationRuntime = {
    execArgv: options.execArgv ?? [],
    env: { NODE_OPTIONS: options.NODE_OPTIONS },
    onGarbageCollection: (listener) => {
      state.listener = listener;
      return () => {
        state.listener = undefined;
      };
    },
    newSpaceBytes: () => state.bytes,
    setFlag: (flag) => state.flags.push(flag),
  };
  return { state, runtime };
}

describe('limitYoungGeneration', () => {
  it('stops the growth once the space has reached the limit, and then stops watching', () => {
    const { state, runtime } = fakeRuntime();
    limitYoungGeneration(runtime);

    state.bytes = YOUNG_GENERATION_LIMIT_BYTES / 2;
    state.listener?.();
    expect(state.flags).toEqual([]);

    state.bytes = YOUNG_GENERATION_LIMIT_BYTES;
    state.listener?.();
    expect(state.flags).toEqual(['--semi-space-growth-factor=1']);
    expect(state.listener).toBeUndefined();
  });

  it.each([
    { execArgv: ['--max-semi-space-size=64'] },
    { NODE_OPTIONS: '--max_semi_space_size=64' },
  ])('leaves a chosen semi space option alone: %o', (options) => {
    const { state, runtime } = fakeRuntime(options);
    limitYoungGeneration(runtime);
    expect(state.listener).toBeUndefined();
  });

  // Node 22 stops at 32 MB by itself and Node 26 sizes this space differently.
  const major = Number(process.versions.node.split('.')[0]);
  it.runIf(major === 24 || major === 25)('keeps a busy Node process at a small young generation', () => {
    const source = new URL('../../src/cli/young-generation.ts', import.meta.url);
    const script = `
      import v8 from 'node:v8';
      const { limitYoungGeneration } = await import(${JSON.stringify(source.href)});
      limitYoungGeneration();
      let kept = [];
      for (let round = 0; round < 200; round += 1) {
        for (let item = 0; item < 20_000; item += 1) kept.push({ text: 'x'.repeat(10) + item });
        if (kept.length > 100_000) kept = [];
        await new Promise((resolve) => setImmediate(resolve));
      }
      const space = v8.getHeapSpaceStatistics().find((each) => each.space_name === 'new_space');
      process.stdout.write(String(space.space_size));
    `;
    const output = execFileSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
      { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } },
    );
    expect(Number(output)).toBeLessThanOrEqual(2 * YOUNG_GENERATION_LIMIT_BYTES);
  });
});
