import os from 'node:os';
import path from 'node:path';

import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  timeout: 90_000,
  expect: { timeout: 30_000 },
  workers: 1,
  reporter: [['list']],
  outputDir: path.join(process.env.TMPDIR || os.tmpdir(), 'alran-web-playwright'),
  use: {
    viewport: { width: 1280, height: 800 },
    // Point this at an installed Chromium when Playwright's own is not there.
    launchOptions: process.env.ALRAN_TEST_CHROMIUM ? { executablePath: process.env.ALRAN_TEST_CHROMIUM } : {},
  },
});
