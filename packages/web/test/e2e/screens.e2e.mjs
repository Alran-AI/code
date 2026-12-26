/** Phone, narrow window, keyboard, offline, and the actions on a conversation. */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { composer, newSession, say, settled, startWorld, watch } from './support.mjs';

test.describe.configure({ mode: 'serial' });

let world;
let context;
let page;
let problems;

test.beforeAll(async ({ browser }) => {
  world = await startWorld();
  context = await browser.newContext({ acceptDownloads: true });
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

const log = () => page.getByRole('log');
const idle = () => expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);

test('steers a running turn and queues a message for afterwards', async () => {
  await newSession(page, world, 'Stream slowly [[slow]]');
  await expect(log()).toContainText('word3 ');
  await composer(page).fill('Queued for later');
  await page.getByLabel('While it is running').selectOption('queue');
  await composer(page).press('Enter');
  await expect(page.locator('.queue')).toContainText('Queued for later');
  await idle();
  await expect(page.locator('.queue')).toHaveCount(0);
  await expect(log()).toContainText('Queued for later');
});

test('attaches a text file and a pasted image', async () => {
  const file = path.join(world.box.dir, 'facts.txt');
  writeFileSync(file, 'the sky is blue\n');
  await page.locator('input[type=file]').setInputFiles(file);
  await composer(page).evaluate((element) => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpVNwAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'dot.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(page.locator('.chips li')).toHaveCount(2);
  await say(page, 'Look at these');
  // The queued message was answered, and now this one is.
  await expect(log().getByText('from the mock model')).toHaveCount(2);
  await idle();
  await expect(log()).toContainText('facts.txt');
  await expect(log().locator('.bubble img')).toBeVisible();
});

test('forks from a message, retries with another model and exports Markdown', async () => {
  const original = page.url();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export as Markdown' }).click();
  const saved = await (await download).path();
  expect(readFileSync(saved, 'utf8')).toContain('Look at these');

  await log().getByRole('button', { name: 'Fork from here' }).last().click();
  await expect(page).not.toHaveURL(original);
  await expect(page).toHaveURL(/\/s\/mvs_/u);
  await expect(log()).toContainText('Look at these');

  const fork = page.url();
  await log().getByRole('button', { name: 'Retry with another model' }).last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Model/u).selectOption({ label: 'second-model · thinking' });
  await dialog.getByRole('button', { name: 'Retry' }).click();
  await expect(page).not.toHaveURL(fork);
  await idle();
  await expect(log()).toContainText('from the mock model');
});

test('shows the branch, the changed file and its diff', async () => {
  await newSession(page, world, 'Add release notes');
  await idle();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Git' }).click();
  await expect(page.locator('main')).toContainText('main');
  // The changed file, listed with its git status.
  await page.getByRole('button', { name: '?? NOTES.md' }).click();
  await expect(page.locator('.diff')).toContainText('# Release notes');
  await expect(page.locator('main')).toContainText('Start the demo project');
});

test('works with the keyboard alone', async () => {
  await page.goto(`${world.origin}/health`);
  await settled(page);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: /Skip to/u })).toBeFocused();
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Usage');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('fits a 390 px phone and a narrow window on every screen', async () => {
  for (const [width, height] of [[390, 844], [820, 700]]) {
    await page.setViewportSize({ width, height });
    for (const route of ['/', '/new', '/runs', '/agents', '/grid', '/git', '/usage', '/catalog', '/prompts', '/health', '/settings']) {
      await page.goto(`${world.origin}${route}`);
      await expect(page.locator('main')).toBeVisible();
      await settled(page);
      await page.waitForTimeout(250);
      const overflow = await page.evaluate(() => {
        const limit = window.innerWidth;
        // Boxes that scroll sideways on purpose hold their own overflow.
        const scrolls = (element) => {
          for (let at = element.parentElement; at; at = at.parentElement) {
            if (/auto|scroll|hidden/u.test(getComputedStyle(at).overflowX) && at !== document.body && at.tagName !== 'MAIN' && !at.matches('.page__body, .page')) return true;
          }
          return false;
        };
        return [...document.querySelectorAll('main *')]
          .filter((element) => element.getBoundingClientRect().right > limit + 1 && !scrolls(element))
          .map((element) => `${element.tagName}.${element.className}`)
          .slice(0, 5);
      });
      expect(overflow, `${route} at ${width}px`).toEqual([]);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${world.origin}/`);
  await page.getByRole('button', { name: 'Sessions and sections' }).click();
  await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Usage' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 800 });
});

test('says when it is offline and recovers', async () => {
  await page.goto(`${world.origin}/`);
  await expect(log()).toBeVisible();
  await world.box.alran(['web', 'stop']);
  await expect(page.locator('.offline')).toBeVisible();
  await world.box.alran(['web', '--port', String(world.port)]);
  await expect(page.locator('.offline')).toHaveCount(0);
  // The requests made while the server was away are expected to fail.
  problems.splice(0);
});
