/**
 * Schedules from the browser and the command line: the background scheduler,
 * a prompt and an Ultra run against the mock model, and the page on a phone.
 */
import { expect, test } from '@playwright/test';

import { settled, startWorld, watch } from './support.mjs';

test.describe.configure({ mode: 'serial' });

let world;
let context;
let page;
let problems;

test.beforeAll(async ({ browser }) => {
  world = await startWorld();
  context = await browser.newContext();
  page = await context.newPage();
  problems = watch(page, world.origin);
  await page.goto(world.url);
});

test.afterAll(async () => {
  await context?.close();
  await world?.stop();
});

test.afterEach(() => {
  expect(problems.splice(0)).toEqual([]);
});

const cli = async (...args) => (await world.box.alran(['schedule', ...args])).stdout;
const dialog = () => page.getByRole('dialog');
const rows = () => page.locator('.page__body ul.rows li');

test('shows an empty page and creates a schedule with the keyboard', async () => {
  await page.getByRole('link', { name: 'Schedules' }).first().click();
  await expect(page.getByRole('heading', { name: 'No schedules yet' })).toBeVisible();
  await page.getByRole('button', { name: 'New schedule' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog()).toHaveCount(0);

  await page.getByRole('button', { name: 'New schedule' }).press('Enter');
  await dialog().getByLabel('What runs').selectOption('prompt');
  await dialog().getByLabel('Prompt', { exact: true }).fill('Write the changelog');
  await dialog().getByRole('combobox', { name: 'Folder' }).fill(world.box.workspace);
  await dialog().getByLabel('Interval').fill('1d');
  await dialog().getByLabel('Time limit per run').fill('5m');
  await dialog().getByLabel('Name (optional)').fill('changelog');
  // A model of the list: what the form sends has to be what `alran exec` takes.
  const model = dialog().getByRole('combobox', { name: 'Model', exact: true });
  await expect(model.locator('option', { hasText: 'second-model' })).toHaveCount(1);
  await model.selectOption({ label: await model.locator('option', { hasText: 'second-model' }).textContent() });
  await dialog().getByLabel('Name (optional)').press('Enter');
  await expect(dialog()).toHaveCount(0);
  await expect(rows()).toContainText(['changelog']);
  await expect(rows().first()).toContainText('every 1d');
  // Creating it started the background scheduler.
  await expect(page.locator('.scheduler')).toContainText('The scheduler is running');
  expect(await cli('list')).toContain('changelog');
});

test('runs it now and shows the run, its log and its session', async () => {
  await page.getByRole('button', { name: 'Run changelog now' }).click();
  await rows().first().getByRole('link', { name: /changelog/u }).click();
  await expect(page.getByRole('heading', { name: 'changelog' })).toBeVisible();
  const run = page.locator('section.card').last().locator('li').first();
  await expect(run.locator('.badge')).toHaveText('succeeded', { timeout: 60_000 });
  await expect(run).toContainText('by hand');
  await run.getByRole('button', { name: 'Log' }).click();
  await expect(dialog().locator('pre')).toContainText('from the mock model');
  await expect(dialog().locator('pre')).toContainText('succeeded');
  await dialog().getByRole('button', { name: 'Close' }).click();
  await run.getByRole('link', { name: 'Session' }).click();
  await expect(page.getByRole('log')).toContainText('Write the changelog');
});

test('the background scheduler fires an Ultra run made on the command line, and the page shows the branch', async () => {
  await cli('add', '--name', 'greeting', '--ultra', 'Create hello.txt with a greeting', '--at', '+3s', '--budget', '2', '--cwd', world.box.workspace);
  await page.goto(`${world.origin}/schedules`);
  await rows().filter({ hasText: 'greeting' }).getByRole('link').click();
  const run = page.locator('section.card').last().locator('li').first();
  await expect(run.locator('.badge')).toHaveText('succeeded', { timeout: 80_000 });
  await expect(run).toContainText('on time');
  await expect(run).toContainText('ultra/');
  await run.getByRole('link', { name: 'Run' }).click();
  await expect(page).toHaveURL(/\/runs\//u);
  await settled(page);
  await expect(page.locator('main')).toContainText('succeeded');
  const history = JSON.parse(await cli('history', '--json'));
  expect(history.filter((entry) => entry.task.name === 'greeting')).toMatchObject([{ status: 'succeeded', trigger: 'due' }]);
});

test('pauses, edits and deletes, and says what is wrong', async () => {
  await page.goto(`${world.origin}/schedules`);
  const row = rows().filter({ hasText: 'changelog' });
  await row.getByRole('button', { name: 'Actions for changelog' }).click();
  await page.getByRole('menuitem', { name: 'Pause' }).click();
  await expect(row.locator('.badge')).toHaveText('paused');

  await row.getByRole('button', { name: 'Actions for changelog' }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  await expect(dialog().getByLabel('Time limit per run')).toHaveValue('5m');
  await expect(dialog().getByRole('combobox', { name: 'Model', exact: true })).toHaveValue(/second-model/u);
  await dialog().getByLabel('When').selectOption('cron');
  await dialog().getByRole('textbox', { name: 'Cron expression' }).fill('not a cron');
  await dialog().getByRole('button', { name: 'Save' }).click();
  await expect(dialog().getByRole('alert')).toContainText('cron expression');
  // The refused request is the point here.
  expect(problems.splice(0).filter((problem) => !problem.includes('400'))).toEqual([]);
  await dialog().getByRole('textbox', { name: 'Cron expression' }).fill('0 3 * * 1-5');
  await dialog().getByRole('button', { name: 'Save' }).click();
  await expect(dialog()).toHaveCount(0);
  await expect(row).toContainText('cron 0 3 * * 1-5');
  await expect(row.locator('.badge')).toHaveText('paused');
  expect(JSON.parse(await cli('show', 'changelog', '--json'))).toMatchObject({ enabled: false, timeLimitMs: 300_000 });

  await row.getByRole('button', { name: 'Actions for changelog' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialog().getByRole('button', { name: 'Delete' }).click();
  await expect(rows()).toHaveCount(1);
});

test('offers to start a scheduler that is off', async () => {
  await cli('add', '--name', 'weekly', '--prompt', 'Look around', '--every', '7d', '--time-limit', '1m', '--cwd', world.box.workspace);
  await cli('daemon', 'stop');
  await page.goto(`${world.origin}/schedules`);
  await expect(page.getByRole('alert')).toContainText('The scheduler is not running');
  await page.getByRole('button', { name: 'Start scheduler' }).click();
  await expect(page.locator('.scheduler')).toContainText('The scheduler is running');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('fits a phone', async () => {
  await page.setViewportSize({ width: 390, height: 780 });
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const wide = () =>
    page.evaluate(() => {
      const body = document.querySelector('.page__body');
      return body ? body.scrollWidth - body.clientWidth : 0;
    });
  await page.goto(`${world.origin}/schedules`);
  await expect(rows().first()).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);
  expect(await wide()).toBeLessThanOrEqual(0);
  await rows().filter({ hasText: 'greeting' }).getByRole('link').click();
  await expect(page.locator('section.card').last().locator('li')).toHaveCount(1);
  expect(await wide()).toBeLessThanOrEqual(0);
  await page.goto(`${world.origin}/schedules`);
  await page.getByRole('button', { name: 'New schedule' }).click();
  await expect(dialog().getByLabel('What runs')).toBeVisible();
  expect(await dialog().evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  if (process.env.ALRAN_TEST_SHOTS) {
    await page.screenshot({ path: `${process.env.ALRAN_TEST_SHOTS}/schedule-phone-form.png` });
    await page.keyboard.press('Escape');
    await page.screenshot({ path: `${process.env.ALRAN_TEST_SHOTS}/schedule-phone-list.png` });
    await rows().filter({ hasText: 'greeting' }).getByRole('link').click();
    await settled(page);
    await page.screenshot({ path: `${process.env.ALRAN_TEST_SHOTS}/schedule-phone-detail.png` });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: `${process.env.ALRAN_TEST_SHOTS}/schedule-detail.png` });
  }
});
