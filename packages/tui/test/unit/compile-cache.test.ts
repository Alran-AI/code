import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { enableTuiCompileCache } from '../../src/cli/compile-cache.js';

describe('compile cache', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'compile-cache-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('sits in the data directory, per version', () => {
    const enable = vi.fn();
    enableTuiCompileCache(dir, '1.2.3', enable);
    expect(enable).toHaveBeenCalledWith(path.join(dir, 'cache', 'node-compile', '1.2.3'));
  });

  it('creates no data directory of its own', () => {
    const enable = vi.fn();
    enableTuiCompileCache(path.join(dir, 'not-yet'), '1.2.3', enable);
    expect(enable).not.toHaveBeenCalled();
    expect(existsSync(path.join(dir, 'not-yet'))).toBe(false);
  });

  it('drops the cache of other versions', async () => {
    const root = path.join(dir, 'cache', 'node-compile');
    mkdirSync(path.join(root, '1.0.0'), { recursive: true });
    mkdirSync(path.join(root, '1.2.3'));
    enableTuiCompileCache(dir, '1.2.3', vi.fn());
    await vi.waitFor(() => expect(existsSync(path.join(root, '1.0.0'))).toBe(false));
    expect(existsSync(path.join(root, '1.2.3'))).toBe(true);
  });
});
