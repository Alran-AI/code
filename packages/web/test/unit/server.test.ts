import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Overview, RunRecord, ScheduleView } from '@alran/schedule';

import { startWebServer, type WebServer } from '../../src/server/server.js';
import type { SessionPage, Snapshot } from '../../src/shared/protocol.js';

const agent = fileURLToPath(new URL('../fixtures/mock-acp-agent.mjs', import.meta.url));
let dir: string;
let server: WebServer;
let cookie: string;

/** `fetch` does not let a test choose Host or Origin. */
function raw(
  target: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; port?: number } = {},
): Promise<{ status: number; headers: Record<string, unknown>; text: string }> {
  return new Promise((resolve, reject) => {
    const sent = request(
      { host: '127.0.0.1', port: options.port ?? server.port, path: target, method: options.method ?? 'GET', headers: options.headers },
      (response) => {
        let text = '';
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, text }));
      },
    );
    sent.on('error', reject);
    sent.end(options.body);
  });
}

const api = async <T>(target: string, body?: unknown, method?: string): Promise<{ status: number; body: T }> => {
  const response = await raw(target, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: JSON.parse(response.text) as T };
};

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  // The mock's slow turn alone takes five seconds, and longer on a busy CI runner.
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out');
}

const snapshot = (id: string) => api<Snapshot>(`/api/sessions/${id}`).then((r) => r.body);
const texts = (value: Snapshot) => value.entries.map((entry) => ('text' in entry ? entry.text : entry.kind));

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'alran-web-server-'));
  const assets = path.join(dir, 'assets');
  mkdirSync(path.join(dir, 'workspace'), { recursive: true });
  mkdirSync(assets);
  writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>Alran</title>');
  server = await startWebServer({
    dataDir: path.join(dir, 'data'),
    host: '127.0.0.1',
    port: 0,
    version: 'test',
    assetsDir: assets,
    alran: [process.execPath, agent],
    env: { ...process.env, HOME: dir, MOCK_ACP_CWD: path.join(dir, 'workspace') },
  });
  const login = await raw(`/login?token=${server.token}`, { headers: { host: `127.0.0.1:${server.port}` } });
  cookie = String((login.headers['set-cookie'] as string[])[0]).split(';')[0]!;
});

afterAll(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('access', () => {
  it('sets an HttpOnly cookie for the right token and keeps the token file private', async () => {
    const login = await raw(`/login?token=${server.token}`);
    expect(login.status).toBe(303);
    expect(String(login.headers['set-cookie'])).toMatch(/^alran_web_session=[a-f0-9]+;.*HttpOnly; SameSite=Strict/u);
    expect(statSync(path.join(dir, 'data', 'web', 'token')).mode & 0o777).toBe(0o600);
  });

  it('rejects a wrong token with 401 and a missing cookie with 401', async () => {
    expect((await raw('/login?token=wrong')).status).toBe(401);
    const json = { 'content-type': 'application/json' };
    expect((await raw('/api/login', { method: 'POST', headers: json, body: '{"token":"wrong"}' })).status).toBe(401);
    expect((await raw('/api/sessions')).status).toBe(401);
    expect((await raw('/api/events')).status).toBe(401);
  });

  it('rejects a foreign Origin or Host with 403, also on streams and pages', async () => {
    const foreign = [
      { origin: 'http://evil.example' },
      { origin: `http://127.0.0.1:${server.port + 1}` },
      { origin: `https://127.0.0.1:${server.port}` },
      { origin: 'null' },
      { host: `evil.example:${server.port}` },
      { 'sec-fetch-site': 'same-site' },
    ];
    for (const headers of foreign) {
      expect((await raw('/api/sessions', { headers: { cookie, ...headers } })).status, JSON.stringify(headers)).toBe(403);
      expect((await raw('/api/events', { headers: { cookie, ...headers } })).status).toBe(403);
    }
    expect((await raw('/', { headers: { host: 'evil.example' } })).status).toBe(403);
  });

  it('treats localhost and 127.0.0.1 on the same port as one origin', async () => {
    for (const host of ['localhost', '127.0.0.1']) {
      for (const from of ['localhost', '127.0.0.1']) {
        const response = await raw('/api/preferences', {
          method: 'POST',
          headers: { cookie, host: `${host}:${server.port}`, origin: `http://${from}:${server.port}`, 'content-type': 'application/json' },
          body: '{"theme":"dark"}',
        });
        expect(response.status, `${from} to ${host}`).toBe(200);
      }
    }
  });

  it('does not serve files outside the app', async () => {
    expect((await raw('/%2e%2e/data/web/token.txt')).status).toBe(404);
    expect((await raw('/s/anything')).text).toContain('<title>Alran</title>');
  });
});

describe('sessions over ACP', () => {
  it('shows a session that was started elsewhere, with its history', async () => {
    const list = (await api<SessionPage>('/api/sessions')).body.sessions;
    expect(list.find((item) => item.id === 'tui-session')).toMatchObject({ title: 'Started in the terminal', status: 'done' });
    expect(texts(await snapshot('tui-session'))).toEqual(['Hello from the TUI', 'An answer in the TUI.']);
  });

  it('creates a session, answers, and keeps the history when read again', async () => {
    const workspace = path.join(dir, 'workspace');
    const { body } = await api<{ sessionId: string }>('/api/sessions', { cwd: workspace, prompt: { text: 'ping' } });
    const done = await until(() => snapshot(body.sessionId), (value) => !value.state.running && value.entries.length === 2);
    expect(texts(done)).toEqual(['ping', 'Echo: ping']);
    expect(texts(await snapshot(body.sessionId))).toEqual(['ping', 'Echo: ping']);
  });

  it('asks for permission, reports needs-you and passes the answer on', async () => {
    await api('/api/sessions/tui-session/prompt', { text: 'permission please' });
    const asking = await until(() => snapshot('tui-session'), (value) => value.state.permissions.length === 1);
    expect((await api<SessionPage>('/api/sessions')).body.sessions.find((item) => item.id === 'tui-session')?.status).toBe('needs-you');
    const [request_] = asking.state.permissions;
    await api(`/api/sessions/tui-session/permissions/${request_!.id}`, { optionId: 'allow-once' });
    const done = await until(() => snapshot('tui-session'), (value) => !value.state.running);
    expect(texts(done).at(-1)).toBe('You chose allow-once.');
    expect((await api(`/api/sessions/tui-session/permissions/${request_!.id}`, { optionId: 'deny' })).status).toBe(409);
  });

  it('queues while busy, refuses a second send, and stops', async () => {
    const workspace = path.join(dir, 'workspace');
    const { body } = await api<{ sessionId: string }>('/api/sessions', { cwd: workspace, prompt: { text: 'slow one' } });
    const url = `/api/sessions/${body.sessionId}`;
    expect((await api(`${url}/prompt`, { text: 'again' })).status).toBe(409);
    expect((await api(`${url}/prompt`, { text: 'later', mode: 'queue' })).body).toEqual({ result: 'queued' });
    await until(() => snapshot(body.sessionId), (value) => value.entries.length === 2);
    await api(`${url}/cancel`, {});
    const stopped = await until(() => snapshot(body.sessionId), (value) => !value.state.running);
    expect(stopped.state.stopReason).toBe('cancelled');
    expect(stopped.state.queue).toEqual([]);
    expect(texts(stopped).at(-1)).toBe('Stopped');
  });

  it('sends a message next when the turn can no longer be steered', async () => {
    const { body } = await api<{ sessionId: string }>('/api/sessions', { cwd: path.join(dir, 'workspace'), prompt: { text: 'slow two' } });
    const url = `/api/sessions/${body.sessionId}`;
    const image = { name: 'a.png', mimeType: 'image/png', data: 'AA==' };
    expect((await api(`${url}/prompt`, { text: 'look', mode: 'steer', attachments: [image] })).status).toBe(409);
    expect(await api(`${url}/prompt`, { text: 'one more', mode: 'steer' })).toMatchObject({ status: 200, body: { result: 'queued' } });
    const done = await until(() => snapshot(body.sessionId), (value) => !value.state.running && texts(value).includes('Echo: one more'));
    expect(done.state.queue).toEqual([]);

    await api(`${url}/prompt`, { text: 'slow three' });
    expect(await api(`${url}/prompt`, { text: 'after delivery closed', mode: 'steer' })).toMatchObject({ status: 200, body: { result: 'queued' } });
    await until(() => snapshot(body.sessionId), (value) => !value.state.running && texts(value).includes('Echo: after delivery closed'));
  }, 90_000);

  it('keeps pin, rename and archive in the web data only', async () => {
    await api('/api/sessions/tui-session/mark', { title: 'Renamed here', pinned: true });
    const list = (await api<SessionPage>('/api/sessions')).body.sessions;
    expect(list.find((item) => item.id === 'tui-session')).toMatchObject({ title: 'Renamed here', pinned: true });
  });

  it('deletes through ACP and answers 404 afterwards', async () => {
    const { body } = await api<{ sessionId: string }>('/api/sessions', { cwd: path.join(dir, 'workspace') });
    expect((await api(`/api/sessions/${body.sessionId}`, undefined, 'DELETE')).status).toBe(200);
    expect((await api(`/api/sessions/${body.sessionId}`)).status).toBe(404);
  });
});

describe('events', () => {
  function read(lastId: string | undefined, count: number): Promise<{ id: string; type: string }[]> {
    return new Promise((resolve, reject) => {
      const found: { id: string; type: string }[] = [];
      let buffer = '';
      const sent = request(
        { host: '127.0.0.1', port: server.port, path: '/api/events', headers: { cookie, ...(lastId ? { 'last-event-id': lastId } : {}) } },
        (response) => {
          response.on('data', (chunk) => {
            buffer += chunk;
            const blocks = buffer.split('\n\n');
            buffer = blocks.pop()!;
            for (const block of blocks) {
              const id = /^id: (.+)$/mu.exec(block)?.[1];
              const data = /^data: (.+)$/mu.exec(block)?.[1];
              if (id && data) found.push({ id, type: (JSON.parse(data) as { type: string }).type });
            }
            if (found.length >= count) {
              sent.destroy();
              resolve(found);
            }
          });
        },
      );
      sent.on('error', reject);
      sent.end();
    });
  }

  it('replays exactly what a reconnecting browser missed', async () => {
    const [hello] = await read(undefined, 1);
    await api('/api/sessions/tui-session/mark', { pinned: false });
    await api('/api/sessions/tui-session/mark', { pinned: true });
    const missed = await read(hello!.id, 2);
    const [epoch, start] = hello!.id.split(':');
    expect(missed.slice(0, 2).map((event) => event.id)).toEqual([`${epoch}:${Number(start) + 1}`, `${epoch}:${Number(start) + 2}`]);
  });

  it('asks a browser from another server run to fetch everything again', async () => {
    expect((await read('00000000:5', 1))[0]?.type).toBe('resync');
  });
});

describe('tens of thousands of sessions', () => {
  it('sends the newest, searches all of them and opens an old one at once', async () => {
    const many = await startWebServer({
      dataDir: path.join(dir, 'many'),
      host: '127.0.0.1',
      port: 0,
      version: 'test',
      assetsDir: path.join(dir, 'assets'),
      alran: [process.execPath, agent],
      env: { ...process.env, HOME: dir, MOCK_ACP_CWD: path.join(dir, 'workspace'), MOCK_ACP_SESSIONS: '2000' },
    });
    const port = many.port;
    const login = await raw(`/login?token=${many.token}`, { port, headers: { host: `127.0.0.1:${port}` } });
    const own = String((login.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    const get = async <T>(target: string): Promise<T> =>
      JSON.parse((await raw(target, { port, headers: { cookie: own } })).text) as T;

    // Older sessions can be opened before the background read reaches them.
    expect((await get<Snapshot>('/api/sessions/old-1999')).summary.title).toBe('Old task 1999');
    const page = await until(() => get<SessionPage>('/api/sessions'), (value) => !value.indexing);
    expect(page.total).toBe(2001);
    expect(page.matching).toBe(2001);
    expect(page.sessions).toHaveLength(150);
    expect((await get<SessionPage>('/api/sessions?limit=450')).sessions).toHaveLength(450);
    const found = await get<SessionPage>('/api/sessions?q=old%20task%201777');
    expect(found.sessions.map((item) => item.id)).toEqual(['old-1777']);
    await many.close();
  });
});

describe('schedules', () => {
  let other: WebServer;
  let session: string;
  let folder: string;
  let spawned: string[];

  const call = async <T>(target: string, body?: unknown, method?: string): Promise<{ status: number; body: T }> => {
    const response = await raw(target, {
      port: other.port,
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { cookie: session, host: `127.0.0.1:${other.port}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: JSON.parse(response.text) as T };
  };

  beforeAll(async () => {
    const data = path.join(dir, 'scheduling');
    folder = path.join(dir, 'workspace');
    spawned = [];
    mkdirSync(path.join(data, 'web'), { recursive: true });
    // What an earlier version of the web kept for itself.
    writeFileSync(
      path.join(data, 'web', 'meta.json'),
      JSON.stringify({ schedules: [{ id: 'old', at: Date.now() + 3_600_000, cwd: folder, goal: 'from before', budget: '2', state: 'pending' }] }),
    );
    other = await startWebServer({
      dataDir: data,
      host: '127.0.0.1',
      port: 0,
      version: 'test',
      assetsDir: path.join(dir, 'assets'),
      alran: [process.execPath, agent],
      env: { ...process.env, HOME: dir, MOCK_ACP_CWD: folder },
      scheduling: { autoStart: false, spawnRunner: (runId) => void spawned.push(runId) },
    });
    const login = await raw(`/login?token=${other.token}`, { port: other.port, headers: { host: `127.0.0.1:${other.port}` } });
    session = String((login.headers['set-cookie'] as string[])[0]).split(';')[0]!;
  });

  afterAll(async () => {
    await other.close();
  });

  it('moves the old web schedules into the shared scheduler, once', async () => {
    const { body } = await call<Overview>('/api/schedules');
    expect(body.schedules).toMatchObject([{ text: 'from before', kind: 'ultra', budgetUsd: 2, enabled: true }]);
    expect(JSON.parse(readFileSync(path.join(dir, 'scheduling', 'web', 'meta.json'), 'utf8'))).toMatchObject({ schedules: [] });
  });

  it('creates, edits, runs, reads and deletes, and says what is wrong', async () => {
    const wrong = await call<{ error: string }>('/api/schedules', { cwd: folder, kind: 'prompt', text: 'x', every: '1d' });
    expect(wrong).toMatchObject({ status: 400, body: { error: expect.stringContaining('time limit') } });
    expect((await call('/api/schedules', { cwd: path.join(dir, 'nowhere'), kind: 'prompt', text: 'x', every: '1d', timeLimit: '1m' })).status).toBe(400);
    expect((await call('/api/schedules/s00000000')).status).toBe(404);

    const made = await call<ScheduleView>('/api/schedules', { name: 'tidy', cwd: '~/workspace', kind: 'prompt', text: 'Tidy', timeLimit: '5m', every: '1d' });
    expect(made).toMatchObject({ status: 200, body: { cwd: folder, permission: 'smart' } });
    const id = made.body.id;
    expect((await call<ScheduleView>(`/api/schedules/${id}`, { enabled: false })).body).toMatchObject({ enabled: false, nextAt: null });
    const run = await call<RunRecord>(`/api/schedules/${id}/run`, {});
    expect(spawned).toEqual([run.body.id]);
    expect((await call(`/api/schedules/${id}/run`, {})).status).toBe(409);
    expect((await call<{ log: string; run: RunRecord }>(`/api/schedule-runs/${run.body.id}`)).body).toMatchObject({ log: '', run: { status: 'starting' } });
    expect((await call<RunRecord>(`/api/schedule-runs/${run.body.id}/cancel`, {})).body).toMatchObject({ cancelRequested: true });
    expect((await call<{ runs: RunRecord[] }>(`/api/schedules/${id}`)).body.runs).toHaveLength(1);
    expect((await call<Overview>('/api/scheduler', { maxParallel: 4 })).body.settings).toEqual({ maxParallel: 4 });
    expect((await call(`/api/schedules/${id}`, undefined, 'DELETE')).status).toBe(409);
    expect((await call(`/api/schedules/${id}?force=1`, undefined, 'DELETE')).status).toBe(200);
  });

  it('makes a one-time schedule of a run that should start later', async () => {
    const at = Date.now() + 7_200_000;
    const made = await call<{ schedule: ScheduleView }>('/api/runs', { cwd: folder, goal: 'Later please', budget: '3', planOnly: true, at });
    expect(made.body.schedule).toMatchObject({ kind: 'ultra', budgetUsd: 3, planOnly: true, when: { kind: 'once' } });
  });
});

it('takes the next free port when the wanted one is busy', async () => {
  const blocker = createServer();
  await new Promise<void>((done) => blocker.listen(0, '127.0.0.1', done));
  const wanted = (blocker.address() as { port: number }).port;
  const other = await startWebServer({
    dataDir: path.join(dir, 'other'),
    host: '127.0.0.1',
    port: wanted,
    version: 'test',
    assetsDir: path.join(dir, 'assets'),
    alran: [process.execPath, agent],
  });
  expect(other.port).toBeGreaterThan(wanted);
  await other.close();
  blocker.close();
});
