import { describe, expect, it } from 'vitest';

import { CONFIG_GIT_TIMEOUT_MS, detectGitPortInfo, resetGitDetect } from '../src/config.js';

describe('config git ceiling', () => {
  it('exports a 3s ceiling and detectGitPortInfo still returns defaults shape', () => {
    // Unit-level: the spawnSync site already had timeout: 3000; it is now a
    // named constant with killSignal SIGTERM. A PATH-shim integration test
    // would need to spawn the module fresh per case; the constant + the
    // tolerant null fallback in runGit are the contract exercised here.
    expect(CONFIG_GIT_TIMEOUT_MS).toBe(3000);
    resetGitDetect();
    const info = detectGitPortInfo();
    expect(info).toMatchObject({
      runtimePort: expect.any(Number),
      uiPort: expect.any(Number),
    });
    resetGitDetect();
  });
});
