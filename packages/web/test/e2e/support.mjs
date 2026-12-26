/** Shared by the browser tests: a sandbox with the built CLI and the web server running. */
import { execFileSync } from 'node:child_process';

import { expect } from '@playwright/test';

import { startMockModel } from '../fixtures/mock-model.mjs';
import { createSandbox } from '../fixtures/sandbox.mjs';

export async function startWorld(options = {}) {
  const mock = await startMockModel();
  const box = await createSandbox(mock, options);
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', ...args], { cwd: box.workspace });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'Start the demo project');
  // Port 0: whatever is free. No test touches the default port.
  const started = await box.alran(['web', '--port', '0']);
  const url = (await box.alran(['web', 'url'])).stdout.trim();
  const { origin, port, searchParams } = new URL(url);
  expect(Number(port)).not.toBe(4747);
  return {
    mock,
    box,
    url,
    origin,
    port: Number(port),
    token: searchParams.get('token'),
    startOutput: started.stdout,
    async stop() {
      await box.alran(['web', 'stop']).catch(() => undefined);
      await box.alran(['schedule', 'daemon', 'stop']).catch(() => undefined);
      await mock.close();
      box.remove();
    },
  };
}

/** Collects what must not happen while a page is used. */
export function watch(page, origin) {
  const problems = [];
  page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()} (${page.url()})`));
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  page.on('response', (response) => response.status() >= 400 && problems.push(`HTTP ${response.status()} ${response.url()}`));
  page.on('request', (request) => {
    const address = request.url();
    if (!address.startsWith(origin) && !/^(data|blob):/u.test(address)) problems.push(`external request: ${address}`);
  });
  return problems;
}

export const composer = (page) => page.getByRole('textbox', { name: 'Message' });

export async function say(page, text) {
  await composer(page).fill(text);
  await composer(page).press('Enter');
}

export async function newSession(page, world, text) {
  await page.getByRole('link', { name: 'New session' }).first().click();
  await page.getByRole('combobox', { name: 'Folder' }).fill(world.box.workspace);
  await say(page, text);
  await expect(page).toHaveURL(/\/s\/mvs_/u);
}

/** Nothing may still be loading. */
export async function settled(page) {
  await expect(page.locator('main .state .spinner')).toHaveCount(0);
}
