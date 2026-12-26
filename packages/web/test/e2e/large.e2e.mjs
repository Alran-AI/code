/** 30,000 transcript entries stay usable: only what is visible is in the page. */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { watch } from './support.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
let dir;
let server;
let origin;
let token;

test.beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'alran-web-large-'));
  server = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./large-server.mjs', import.meta.url)), dir, path.join(root, 'dist/web')],
    { cwd: root, env: {
        ...process.env,
        HOME: dir,
        MOCK_ACP_ENTRIES: '30000',
        MOCK_ACP_CWD: dir,
        // Workspace packages are read from their sources, as the type check does.
        TSX_TSCONFIG_PATH: path.join(root, 'tsconfig.standalone.json'),
      }, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const line = await new Promise((resolve, reject) => {
    server.stdout.once('data', (chunk) => resolve(String(chunk)));
    server.once('exit', (code) => reject(new Error(`The server exited with ${code}`)));
  });
  const [port, secret] = line.trim().split(' ');
  origin = `http://127.0.0.1:${port}`;
  token = secret;
});

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise((done) => server.once('exit', done));
  }
  rmSync(dir, { recursive: true, force: true });
});

test('scrolls a transcript of 30,000 entries smoothly', async ({ page }) => {
  const problems = watch(page, origin);
  await page.goto(`${origin}/login?token=${token}`);
  const opened = Date.now();
  await page.goto(`${origin}/s/large-session`);
  const log = page.getByRole('log');
  await expect(log.getByText('Entry number 30000', { exact: true })).toBeInViewport({ timeout: 60_000 });
  const openMs = Date.now() - opened;

  const rows = await page.locator('.transcript__row').count();
  expect(rows).toBeLessThan(60);

  // Scroll through the whole transcript and measure how long each frame takes.
  const frames = await log.evaluate(async (element) => {
    const times = [];
    const next = () => new Promise((done) => requestAnimationFrame(done));
    let last = performance.now();
    for (let step = 0; step <= 120; step += 1) {
      element.scrollTop = (element.scrollHeight * (120 - step)) / 120;
      await next();
      const now = performance.now();
      times.push(now - last);
      last = now;
    }
    return times.sort((a, b) => a - b);
  });
  const median = frames[Math.floor(frames.length / 2)];
  const slowest = frames[Math.floor(frames.length * 0.95)];
  console.log(`30,000 entries: open ${openMs} ms, ${rows} rows in the page, frame median ${median.toFixed(1)} ms, p95 ${slowest.toFixed(1)} ms`);
  expect(median).toBeLessThan(50);
  expect(slowest).toBeLessThan(150);
  await log.focus();
  await expect(async () => {
    await page.keyboard.press('Home');
    await expect(log.getByText('Entry number 1', { exact: true })).toBeInViewport({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole('button', { name: /latest|bottom|newest/iu }).click();
  await expect(log.getByText('Entry number 30000', { exact: true })).toBeInViewport();
  expect(problems).toEqual([]);
});
