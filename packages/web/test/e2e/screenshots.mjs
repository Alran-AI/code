/**
 * Takes the screenshots of every main screen, desktop and phone, into
 * docs/web/screenshots, from the built CLI with a mock model. Fails on any
 * console error.
 *
 *   node packages/web/test/e2e/screenshots.mjs
 */
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, expect } from '@playwright/test';

import { composer, newSession, say, settled, startWorld, watch } from './support.mjs';

const out = fileURLToPath(new URL('../../../../docs/web/screenshots/', import.meta.url));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const world = await startWorld();
const browser = await chromium.launch(
  process.env.ALRAN_TEST_CHROMIUM ? { executablePath: process.env.ALRAN_TEST_CHROMIUM } : {},
);
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await context.newPage();
const problems = watch(page, world.origin);

async function shot(name) {
  await settled(page);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  for (const [device, size] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
    await page.setViewportSize(size);
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(out, `${name}-${device}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}
const idle = () => expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
const open = async (route) => {
  await page.goto(`${world.origin}${route}`);
  await expect(page.locator('main')).toBeVisible();
  await settled(page);
};

try {
  await page.goto(`${world.origin}/`);
  await expect(page.getByRole('button', { name: /sign in/iu })).toBeVisible();
  await shot('01-login');
  // Asking who you are is answered with 401 until the token is given.
  problems.splice(0);

  await page.goto(world.url);
  await expect(page.getByRole('heading', { name: 'No sessions yet' })).toBeVisible();
  await shot('02-empty');

  await newSession(page, world, 'Please run the tests');
  await idle();
  await say(page, 'Add release notes');
  await expect(page.locator('.filediff')).toBeVisible();
  await idle();
  await shot('03-chat');

  await page.getByLabel(/^Permission mode/u).selectOption('default');
  await say(page, 'Check the service');
  await expect(page.getByRole('region', { name: 'Permission request' })).toBeVisible();
  await shot('04-permission');
  await page.getByRole('button', { name: 'Allow once' }).click();
  await idle();
  await page.getByLabel(/^Permission mode/u).selectOption('auto');

  await say(page, 'Plan the work');
  await expect(page.getByText('Todo · 1 of 3 done')).toBeVisible();
  await idle();
  await shot('05-todo');

  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: 'Search' }).fill('release');
  await page.waitForTimeout(1200);
  await shot('06-search');
  await page.keyboard.press('Escape');

  await newSession(page, world, 'Ask me for a colour');
  await expect(page.getByRole('form', { name: 'Question' })).toBeVisible();
  await shot('07-question');
  await page.getByLabel('Violet').check();
  await page.getByRole('button', { name: 'Answer' }).click();
  await idle();

  await open('/new');
  await shot('08-new-session');

  await open('/runs?new=1');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Folder' }).fill(world.box.workspace);
  await dialog.getByLabel('Goal').fill('Create hello.txt with a greeting');
  await dialog.getByLabel('Budget in dollars').fill('1');
  await shot('09-new-run');
  await dialog.getByRole('button', { name: 'Start run' }).click();
  await expect(page.getByText('2 of 2 proven')).toBeVisible({ timeout: 180_000 });
  await shot('10-run-board');
  await page.getByRole('tab', { name: 'Result and diff' }).click();
  await expect(page.locator('.diff')).toContainText('Hello!');
  await shot('11-run-result');

  await open('/runs');
  await shot('12-runs');
  await open('/agents');
  await expect(page.getByRole('table')).toBeVisible();
  await shot('13-agents');

  await open('/grid');
  const add = page.getByLabel('Add a session to the grid');
  for (let index = 0; index < 2; index += 1) await add.selectOption({ index: 1 });
  await expect(page.locator('.grid__cell')).toHaveCount(2);
  await shot('14-grid');

  await open('/git');
  await page.getByRole('button', { name: /NOTES\.md/u }).first().click();
  await expect(page.locator('.diff')).toContainText('Release notes');
  await shot('15-git');

  await open('/usage');
  await expect(page.getByText(/Still adding up/u)).toHaveCount(0, { timeout: 60_000 });
  await shot('16-usage');
  await open('/catalog');
  await expect(page.getByRole('heading', { name: 'Providers' })).toBeVisible();
  await shot('17-models-and-plugins');
  await open('/prompts');
  await shot('18-prompts');
  await open('/health');
  await shot('19-health');
  await open('/settings');
  await shot('20-settings');

  await page.getByRole('button', { name: 'Dark theme' }).first().click();
  await open('/');
  await expect(composer(page)).toBeVisible();
  await shot('21-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Sessions and sections' }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, '22-drawer-phone.png') });

  expect(problems, 'console errors, failed requests and external requests').toEqual([]);
  console.log(`Screenshots are in ${out}`);
} catch (error) {
  console.log(problems);
  throw error;
} finally {
  await browser.close();
  await world.stop();
}
