/** The built app in a real browser, against the real runtime. Only the model is mocked. */
import { createServer } from 'node:http';

import { expect, test } from '@playwright/test';

import { composer, newSession, say, settled, startWorld, watch } from './support.mjs';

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
});

test.afterAll(async () => {
  await context?.close();
  await world?.stop();
});

test.afterEach(async () => {
  // A failed request is only half the story: the server says why in its log.
  if (problems.some((problem) => problem.startsWith('HTTP 5'))) {
    console.log((await world.box.alran(['web', 'logs', '-n', '20'])).stdout);
  }
  expect(problems.splice(0)).toEqual([]);
});

test('prints a login address and rejects a wrong token and a foreign Origin', async ({ request }) => {
  expect(world.startOutput).toContain(`Open ${world.origin}/login?token=`);
  expect((await request.get(`${world.origin}/login?token=nope`, { maxRedirects: 0 })).status()).toBe(401);
  expect((await request.post(`${world.origin}/api/login`, { data: { token: 'nope' } })).status()).toBe(401);
  expect((await request.get(`${world.origin}/api/sessions`)).status()).toBe(401);
  const foreign = { origin: 'http://evil.example' };
  expect((await request.post(`${world.origin}/api/login`, { data: { token: world.token }, headers: foreign })).status()).toBe(403);
  expect((await request.get(`${world.origin}/api/events`, { headers: foreign })).status()).toBe(403);
});

test('signs in and shows a styled, real empty state on the default route', async () => {
  await page.goto(world.url);
  await expect(page.getByRole('heading', { name: 'No sessions yet' })).toBeVisible();
  await expect(page.getByText('Session not found')).toHaveCount(0);
  const styles = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      sidebar: getComputedStyle(document.querySelector('.side')).backgroundColor,
      layout: getComputedStyle(document.querySelector('.app')).display,
      font: getComputedStyle(document.body).fontFamily,
      geist: document.fonts.check('13px Geist'),
    };
  });
  expect(styles).toMatchObject({ sidebar: 'rgb(244, 244, 245)', layout: 'grid', geist: true });
  expect(styles.font).toContain('Geist');
  const cookie = (await context.cookies()).find((item) => item.name === 'alran_web_session');
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
});

test('accepts a POST from the page on localhost and on 127.0.0.1', async () => {
  for (const host of ['127.0.0.1', 'localhost']) {
    const tab = await context.newPage();
    await tab.goto(`http://${host}:${world.port}/login?token=${world.token}`);
    const status = await tab.evaluate(async () =>
      (await fetch('/api/preferences', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status,
    );
    expect(status, host).toBe(200);
    await tab.close();
  }
});

test('starts a session and streams the answer while it is written', async () => {
  await newSession(page, world, 'Stream slowly [[slow]]');
  const log = page.getByRole('log');
  await expect(log).toContainText('word3 ');
  await expect(log).not.toContainText('word100');
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
});

test('stops the running turn', async () => {
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('log')).toContainText('Stopped');
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
  await expect(page.getByRole('log')).not.toContainText('word100');
});

test('shows a tool call with command, output, exit code and duration', async () => {
  await newSession(page, world, 'Please run the tests');
  const card = page.locator('.tool').first();
  await expect(card).toContainText('exit 0');
  await expect(card).toContainText(/\d+ (ms)|\d+\.\d s/u);
  await card.getByRole('button').click();
  await expect(card.locator('.tool__command')).toContainText('$ printf');
  await expect(card.locator('.tool__output')).toContainText('4 passing');
  await expect(page.getByRole('log')).toContainText('The tool finished.');
});

test('keeps a failed call open and shows a file change as a diff', async () => {
  await say(page, 'Now break the build');
  const failed = page.locator('.tool--failed');
  await expect(failed).toContainText('exit 2');
  await expect(failed.locator('.tool__output')).toContainText('TS2322');
  await expect(failed.getByRole('button')).toBeDisabled();
  await say(page, 'Add release notes');
  await expect(page.locator('.filediff').first()).toContainText('NOTES.md');
  await expect(page.locator('.diff__line--add').first()).toContainText('# Release notes');
});

test('keeps the history after a reload', async () => {
  await page.reload();
  const log = page.getByRole('log');
  await expect(log).toContainText('Please run the tests');
  await expect(log).toContainText('Add release notes');
  await expect(page.locator('.tool')).toHaveCount(3);
});

test('asks for permission and continues with the answer', async () => {
  await page.getByLabel(/^Permission mode/u).selectOption('default');
  await say(page, 'Check the service');
  const request = page.getByRole('region', { name: 'Permission request' });
  await expect(request).toContainText('curl');
  await expect(page.getByRole('status').filter({ hasText: 'needs you' })).toBeVisible();
  await request.getByRole('button', { name: 'Allow once' }).click();
  await expect(request).toHaveCount(0);
  await expect(page.locator('.tool').last()).toContainText('exit 0');
  await page.getByLabel(/^Permission mode/u).selectOption('auto');
});

test('answers a question and shows the todo list', async () => {
  await say(page, 'Ask me for a colour');
  const question = page.getByRole('form', { name: 'Question' });
  await question.getByLabel('Violet').check();
  await question.getByRole('button', { name: 'Answer' }).click();
  await expect(question).toHaveCount(0);
  await say(page, 'Plan the work');
  await expect(page.getByText('Todo · 1 of 3 done')).toBeVisible();
});

test('completes @ files and / commands', async () => {
  await composer(page).pressSequentially('@READ');
  await expect(page.getByRole('option', { name: 'README.md' })).toBeVisible();
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('@README.md ');
  await composer(page).fill('');
  await composer(page).pressSequentially('/sta');
  await expect(page.getByRole('option', { name: /\/status/u })).toBeVisible();
  await composer(page).press('Tab');
  await expect(composer(page)).toHaveValue('/status ');
  await composer(page).fill('');
});

test('shows a session started with alran exec, and continues it', async () => {
  await world.box.alran(['exec', 'This one was started with exec', '--timeout', '30s']);
  await page.getByRole('navigation', { name: 'Sessions' }).getByRole('link', { name: /started with exec/u }).click();
  await expect(page.getByRole('log')).toContainText('from the mock model');
  await say(page, 'Continue it from the web');
  await expect(page.getByRole('log').getByText('from the mock model')).toHaveCount(2);
  const resumed = await world.box.alran(['exec', 'resume', '--help']).catch(() => undefined);
  expect(resumed).toBeDefined();
});

test('finds text in all sessions and opens it', async () => {
  await page.keyboard.press('Control+k');
  const search = page.getByRole('combobox', { name: 'Search' });
  // Words that are in no title, only inside one conversation.
  await search.fill('break the build');
  await page.getByRole('option', { name: /break the build/u }).click();
  await expect(page.getByRole('log').getByText('Now break the build', { exact: true })).toBeInViewport();
});

test('renames, pins and deletes a session', async () => {
  const sessions = page.getByRole('navigation', { name: 'Sessions' });
  await sessions.getByRole('button', { name: /^Actions for Continue|^Actions for This one/u }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Renamed in the web');
  await page.getByRole('button', { name: 'Save' }).click();
  await sessions.getByRole('button', { name: 'Actions for Renamed in the web' }).click();
  await page.getByRole('menuitem', { name: 'Pin' }).click();
  await expect(sessions.getByRole('region', { name: 'Pinned' })).toContainText('Renamed in the web');
  await sessions.getByRole('button', { name: 'Actions for Renamed in the web' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(sessions).not.toContainText('Renamed in the web');
});

test('starts an Ultra run and shows its criteria', async () => {
  await page.goto(`${world.origin}/runs?new=1`);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Folder' }).fill(world.box.workspace);
  await dialog.getByLabel('Goal').fill('Create hello.txt with a greeting');
  await dialog.getByLabel('Budget in dollars').fill('1');
  await dialog.getByLabel(/Plan only/u).check();
  await dialog.getByRole('button', { name: 'Start run' }).click();
  await expect(page).toHaveURL(/\/runs\/\d{8}-[a-f0-9]+/u);
  await expect(page.getByText('A file named hello.txt exists')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('0 of 2 proven')).toBeVisible();
  await expect(page.getByText(/Let it build: alran ultra resume/u)).toBeVisible({ timeout: 80_000 });
  await page.getByRole('tab', { name: 'Live log' }).click();
  await expect(page.getByLabel('Run log')).toContainText('writing down what has to be true');
  await page.getByRole('tab', { name: 'Report' }).click();
  await expect(page.locator('.md')).toContainText('greeting');
});

test('runs Ultra to a result: ask, pause, resume, checks, verify and the diff', async () => {
  test.setTimeout(240_000);
  await page.goto(`${world.origin}/runs?new=1`);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Folder' }).fill(world.box.workspace);
  await dialog.getByLabel('Goal').fill('Create hello.txt with a greeting');
  await dialog.getByLabel('Budget in dollars').fill('1');
  await dialog.getByRole('button', { name: 'Start run' }).click();
  await expect(page).toHaveURL(/\/runs\/\d{8}-[a-f0-9]+/u);
  const controls = page.getByRole('group', { name: 'Control the run' });

  await controls.getByRole('button', { name: 'Ask' }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('What are you doing?');
  await page.getByRole('dialog').getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('main')).toContainText('from the mock model');

  await controls.getByRole('button', { name: 'Pause' }).click();
  await expect(controls.getByRole('button', { name: 'Resume' })).toBeVisible({ timeout: 60_000 });
  await controls.getByRole('button', { name: 'Resume' }).click();

  await expect(page.getByText('2 of 2 proven')).toBeVisible({ timeout: 150_000 });
  await expect(page.locator('main')).toContainText('test -f hello.txt');
  await controls.getByRole('button', { name: 'Verify' }).click();
  await expect(page.locator('main')).toContainText('1 of 1 proofs hold');
  await page.getByRole('tab', { name: 'Result and diff' }).click();
  await expect(page.locator('.diff')).toContainText('Hello!');
});

test('navigates every main screen without errors or endless loading', async () => {
  await page.goto(`${world.origin}/`);
  await expect(page).toHaveURL(/\/s\//u);
  await expect(page.getByText('Session not found')).toHaveCount(0);
  const screens = ['Ultra runs', 'Agents', 'Grid', 'Git', 'Usage', 'Models & plugins', 'Prompts', 'Health', 'Settings'];
  for (const name of screens) {
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name }).click();
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    await settled(page);
    await expect(page.locator('main .state--error')).toHaveCount(0);
    await expect(page.locator('main .hint').filter({ hasText: /Loading/u })).toHaveCount(0);
  }
});

test('lists its own processes, saves a prompt and watches sessions in a grid', async () => {
  await page.goto(`${world.origin}/agents`);
  await expect(page.getByRole('cell', { name: /alran web/u })).toBeVisible();
  await expect(page.getByRole('cell', { name: /Web agent \(alran acp\)/u })).toBeVisible();
  await page.goto(`${world.origin}/prompts`);
  await page.getByRole('button', { name: 'New prompt' }).click();
  await page.getByLabel('Title').fill('Run the tests');
  await page.getByRole('dialog').getByLabel('Prompt').fill('Please run the tests');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Use' }).click();
  await expect(composer(page)).toHaveValue('Please run the tests');
  await page.goto(`${world.origin}/grid`);
  const add = page.getByLabel('Add a session to the grid');
  for (let index = 0; index < 2; index += 1) await add.selectOption({ index: 1 });
  await expect(page.locator('.grid__cell')).toHaveCount(2);
  await settled(page);
});

test('follows the server across a restart and keeps every session', async () => {
  await page.goto(`${world.origin}/`);
  await expect(page).toHaveURL(/\/s\//u);
  const count = await page.locator('.srow').count();
  await world.box.alran(['web', 'restart', '--port', String(world.port)]);
  await expect(page.locator('.offline')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.srow')).toHaveCount(count);
  await expect(page.getByRole('log')).toBeVisible();
  // What the dropped connection logged while the server was away is expected.
  problems.splice(0);
});

test('takes the next port when one is busy, and says so', async () => {
  const blocker = createServer();
  await new Promise((done) => blocker.listen(0, '127.0.0.1', done));
  const busy = blocker.address().port;
  await world.box.alran(['web', 'stop']);
  const { stdout } = await world.box.alran(['web', '--port', String(busy)]);
  expect(stdout).toMatch(new RegExp(`Port ${busy} is taken\\. Using \\d+\\.`, 'u'));
  const again = await world.box.alran(['web', '--port', String(busy)]);
  expect(again.stdout).toContain('already');
  const status = await world.box.alran(['web', 'status']);
  expect(status.stdout).toContain('is running');
  expect((await world.box.alran(['web', 'logs'])).stdout).toContain('alran web');
  expect((await world.box.alran(['web', 'stop'])).stdout).toContain('Stopped');
  await expect(world.box.alran(['web', 'status'])).rejects.toMatchObject({ code: 3 });
  blocker.close();
  problems.splice(0);
});
