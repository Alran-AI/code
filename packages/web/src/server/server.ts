/**
 * The web server: an ACP client for sessions, a reader and messenger for Ultra
 * runs, and the pages that show them. It starts no model and no agent of its own.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import type {
  Bootstrap,
  NewRunBody,
  NewSessionBody,
  PromptBody,
  RunDetail,
} from '../shared/protocol.js';
import { Auth, readOrCreateToken } from './auth.js';
import { AlranCli } from './cli.js';
import { EventHub } from './events.js';
import {
  commitDiff,
  gitDiff,
  gitStatus,
  listFiles,
  matchFiles,
  rangeDiff,
  readText,
  repositoryRoot,
} from './git.js';
import { readHealth } from './health.js';
import { HttpError, readJson, Router, sendJson, serveAsset, setSecurityHeaders } from './http.js';
import { MetaStore } from './meta.js';
import { ProcessMonitor, type ProcessContext } from './processes.js';
import { Runs, type UltraControl } from './runs.js';
import { ScheduleService, type ScheduleServiceHost } from '@alran/schedule';
import { explained, registerScheduleRoutes, takeOverSchedules } from './schedules.js';
import { within } from './paths.js';
import { Conflict, NeedsLogin, NotFound, projectName, Sessions } from './sessions.js';
import { UsageReader } from './usage.js';

export interface WebServerOptions {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly version: string;
  readonly assetsDir: string;
  /** How to start `alran`, for example `['node', '/usr/lib/alran/cli.js']`. */
  readonly alran: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly ultra?: UltraControl;
  readonly log?: (line: string) => void;
  /** For tests: how schedules start processes. */
  readonly scheduling?: ScheduleServiceHost;
}

export interface WebServer {
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly url: string;
  close(): Promise<void>;
}

const PORT_ATTEMPTS = 30;
const HEARTBEAT_MS = 20_000;
const POLL_MS = 3_000;

export function webDirectory(dataDir: string): string {
  return path.join(dataDir, 'web');
}

export function addressHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return host.includes(':') ? `[${host}]` : host;
}

export async function startWebServer(options: WebServerOptions): Promise<WebServer> {
  const { dataDir, host, version, assetsDir } = options;
  const env = options.env ?? process.env;
  const log = options.log ?? (() => undefined);
  const webDir = webDirectory(dataDir);
  const token = readOrCreateToken(webDir);
  const meta = new MetaStore(webDir);
  const hub = new EventHub();
  let boundPort = options.port;
  const auth = new Auth(token, { host, port: () => boundPort });
  const home = env.HOME || homedir();

  const ntfy = (title: string, body: string): void => {
    const url = meta.value.preferences.ntfyUrl;
    if (!url) return;
    fetch(url, {
      method: 'POST',
      body,
      headers: { title: title.replaceAll(/[^\x20-\x7e]/gu, '?') },
      signal: AbortSignal.timeout(10_000),
    }).catch((error: unknown) => log(`ntfy: ${String(error)}`));
  };
  const notify = (title: string, body: string, ref: { sessionId?: string; runId?: string }): void => {
    hub.publish({ type: 'notify', title, body, ...ref });
    ntfy(title, body);
  };

  const sessions = new Sessions({
    agent: {
      command: [...options.alran, 'acp'],
      cwd: home,
      env,
      version,
      log,
    },
    hub,
    meta,
    uploadsDir: path.join(webDir, 'uploads'),
    notify: (title, body, sessionId) => notify(title, body, { sessionId }),
  });
  const projects = (): string[] => meta.value.projects;
  const runs = options.ultra ? new Runs(options.ultra, projects) : undefined;
  const needRuns = (): Runs => {
    if (!runs) throw new HttpError(501, 'Ultra is not available.');
    return runs;
  };
  const cli = new AlranCli(options.alran, env, home);
  const processes = new ProcessMonitor({
    dataDir,
    onlyOwnData: env.ALRAN_WEB_PROCESS_SCOPE === 'data-dir',
  });
  const processContext = (): ProcessContext => {
    const working = sessions.working();
    return {
      selfPid: process.pid,
      acpPid: sessions.agent.pid,
      acpAction: working.length
        ? `Working on ${working.map((session) => session.title).join(', ')}`
        : 'Idle',
      runs: runs?.holders() ?? new Map(),
    };
  };
  const usage = new UsageReader(sessions, meta);
  const schedules = new ScheduleService({
    dataDir,
    alran: options.alran,
    env,
    log,
    ...options.scheduling,
  });

  /* ---------------------------------------------------------------- routes -- */

  const router = new Router();
  const text = (value: unknown, name: string): string => {
    if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${name} is missing.`);
    return value;
  };
  const directory = async (value: unknown): Promise<string> => {
    const dir = text(value, 'Folder');
    const full = dir.startsWith('~/') ? path.join(home, dir.slice(2)) : path.resolve(home, dir);
    const info = await within(stat(full)).catch((error: unknown) => {
      if (error instanceof HttpError) throw error;
      return undefined;
    });
    if (info?.isDirectory()) return full;
    throw new HttpError(400, `There is no folder ${full}.`);
  };

  router.get('/api/bootstrap', async (): Promise<Bootstrap> => {
    await sessions.list().catch((error: unknown) => {
      if (!(error instanceof NeedsLogin)) throw error;
    });
    return {
      version,
      home,
      dataDir,
      projects: projects(),
      preferences: meta.value.preferences,
      needsLogin: sessions.needsLogin,
      ultra: Boolean(runs),
    };
  });
  router.post('/api/preferences', async (c) => {
    const body = await c.body();
    meta.change((value) => {
      if (body.theme === 'light' || body.theme === 'dark') value.preferences.theme = body.theme;
      if (typeof body.ntfyUrl === 'string') {
        const url = body.ntfyUrl.trim();
        if (url && !/^https?:\/\/\S+$/u.test(url)) throw new HttpError(400, 'Enter an http or https address.');
        if (url) value.preferences.ntfyUrl = url;
        else delete value.preferences.ntfyUrl;
      }
    });
    return meta.value.preferences;
  });

  router.get('/api/sessions', (c) =>
    sessions.list({
      limit: Number(c.query.get('limit')) || undefined,
      search: c.query.get('q') ?? undefined,
      archived: c.query.get('archived') === '1',
    }),
  );
  router.post('/api/sessions', async (c) => {
    const body = (await c.body()) as unknown as NewSessionBody;
    return { sessionId: await sessions.create({ ...body, cwd: await directory(body.cwd) }) };
  });
  router.get('/api/sessions/:id', (c) => sessions.snapshot(c.params.id!));
  router.post('/api/sessions/:id/prompt', async (c) => {
    const body = (await c.body()) as unknown as PromptBody;
    return { result: await sessions.prompt(c.params.id!, { ...body, text: String(body.text ?? '') }) };
  });
  router.post('/api/sessions/:id/cancel', (c) => sessions.cancel(c.params.id!));
  router.delete('/api/sessions/:id/queue/:item', (c) => sessions.unqueue(c.params.id!, c.params.item!));
  router.post('/api/sessions/:id/permissions/:request', async (c) => {
    const body = await c.body();
    sessions.answerPermission(
      c.params.id!,
      c.params.request!,
      typeof body.optionId === 'string' ? body.optionId : undefined,
    );
  });
  router.post('/api/sessions/:id/questions/:request', async (c) => {
    const body = await c.body();
    sessions.answerQuestion(
      c.params.id!,
      c.params.request!,
      body.content as Record<string, string | string[]> | undefined,
    );
  });
  router.post('/api/sessions/:id/config', async (c) => {
    const body = await c.body();
    await sessions.setConfig(c.params.id!, text(body.configId, 'Option'), text(body.value, 'Value'));
  });
  router.post('/api/sessions/:id/mode', async (c) => {
    await sessions.setMode(c.params.id!, text((await c.body()).modeId, 'Mode'));
  });
  router.post('/api/sessions/:id/mark', async (c) => {
    const body = await c.body();
    sessions.mark(c.params.id!, {
      ...(typeof body.title === 'string' ? { title: body.title.trim().slice(0, 200) } : {}),
      ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
      ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
    });
  });
  router.post('/api/sessions/:id/fork', async (c) => {
    const body = await c.body();
    return {
      sessionId: await sessions.fork(
        c.params.id!,
        typeof body.messageId === 'string' ? body.messageId : undefined,
      ),
    };
  });
  router.post('/api/sessions/:id/stop-agents', (c) => sessions.stopAgents(c.params.id!));
  router.delete('/api/sessions/:id', (c) => sessions.remove(c.params.id!));
  router.get('/api/search', async (c) => {
    const query = (c.query.get('q') ?? '').trim();
    return query ? sessions.search(query) : { results: [], scanned: 0, truncated: false };
  });

  router.get('/api/catalog', (c) => sessions.catalog(c.query.get('cwd') || undefined));
  router.post('/api/catalog/model', async (c) => {
    const body = await c.body();
    await sessions.selectModel({
      providerId: text(body.providerId, 'Provider'),
      modelId: text(body.modelId, 'Model'),
      ...(typeof body.variant === 'string' ? { variant: body.variant } : {}),
    });
  });
  router.post('/api/catalog/permission-mode', async (c) => {
    await sessions.setPermissionMode(text((await c.body()).mode, 'Mode'));
  });
  router.get('/api/providers', () => cli.providers());
  router.get('/api/plugins', () => cli.plugins());
  router.post('/api/plugins', async (c) => {
    const body = await c.body();
    await cli.setPlugin(text(body.id, 'Plugin'), body.enabled === true);
  });

  router.get('/api/folders', async (c) => {
    const at = await directory(c.query.get('path') || home);
    let names: string[] = [];
    try {
      names = (await within(readdir(at, { withFileTypes: true })))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      // A folder that cannot be read has no entries.
    }
    return { path: at, parent: path.dirname(at), folders: names.slice(0, 500) };
  });

  const workspace = directory;
  router.get('/api/files', async (c) => ({
    files: matchFiles(await listFiles(await workspace(c.query.get('cwd'))), c.query.get('q') ?? ''),
  }));
  router.get('/api/file', async (c) => {
    const cwd = await workspace(c.query.get('cwd'));
    const root = (await repositoryRoot(cwd)) ?? cwd;
    const content = await readText(root, text(c.query.get('path'), 'File'));
    if (content === undefined) throw new HttpError(404, 'This file cannot be shown: it is missing, binary or larger than 1 MB.');
    return { content };
  });
  router.get('/api/git', async (c) => ({ status: await gitStatus(await workspace(c.query.get('cwd'))) }));
  router.get('/api/git/diff', async (c) => {
    const cwd = await workspace(c.query.get('cwd'));
    const commit = c.query.get('commit');
    return {
      diff: commit ? await commitDiff(cwd, commit) : await gitDiff(cwd, text(c.query.get('path'), 'File')),
    };
  });

  router.get('/api/runs', async () => {
    await needRuns().discover(sessions.folders());
    return { runs: needRuns().list() };
  });
  router.post('/api/runs', async (c) => {
    const body = (await c.body()) as unknown as NewRunBody;
    const run = {
      ...body,
      cwd: await directory(body.cwd),
      goal: text(body.goal, 'Goal'),
    };
    meta.seeProjects([run.cwd]);
    // "Start later" is a one-time schedule.
    if (run.at !== undefined) {
      const schedule = await explained(() =>
        schedules.create({
          kind: 'ultra',
          cwd: run.cwd,
          text: run.goal,
          budgetUsd: run.budget || 5,
          ...(run.worker ? { model: run.worker } : {}),
          ...(run.planOnly ? { planOnly: true } : {}),
          at: new Date(Number(run.at)).toISOString(),
        }),
      );
      return { schedule };
    }
    const started = await needRuns().start(run);
    hub.publish({ type: 'runs' });
    return { runId: started.runId };
  });
  registerScheduleRoutes({
    router,
    schedules,
    directory,
    sawProject: (folder) => meta.seeProjects([folder]),
  });
  const runDetail = (id: string): RunDetail => {
    const found = needRuns().detail(id);
    if (!found) throw new HttpError(404, 'There is no such run.');
    return found;
  };
  router.get('/api/runs/:id', (c) => runDetail(c.params.id!));
  router.get('/api/runs/:id/diff', async (c) => {
    const run = runDetail(c.params.id!);
    if (!run.result) return { diff: '' };
    return { diff: await rangeDiff(run.project, run.result.base, run.result.commit) };
  });
  router.post('/api/runs/:id/:command', async (c) => {
    const body = await c.body();
    // Ultra says why a command cannot be done now; that is a conflict, not a broken server.
    const result = await needRuns().command(c.params.id!, c.params.command!, {
      ...(typeof body.text === 'string' ? { text: body.text } : {}),
      ...(body.answers ? { answers: body.answers as Record<string, string> } : {}),
    }).catch((error: Error) => {
      throw new Conflict(error.message);
    });
    hub.publish({ type: 'runs' });
    return result;
  });

  router.get('/api/processes', () => processes.list(processContext()));
  router.post('/api/processes/stop', async (c) => {
    const body = await c.body();
    const context = processContext();
    const pids =
      body.all === true
        ? processes.list(context).filter((entry) => !entry.self).map((entry) => entry.pid)
        : Array.isArray(body.pids)
          ? body.pids.filter((pid): pid is number => Number.isInteger(pid))
          : [];
    return { stopped: processes.stop(pids, context) };
  });
  router.post('/api/processes/send', async (c) => {
    const body = await c.body();
    const linkId = text(body.linkId, 'Session');
    if (!processes.list(processContext()).some((entry) => entry.linkId === linkId)) {
      throw new HttpError(404, 'That process does not take messages any more.');
    }
    return processes.send(linkId, text(body.text, 'Message'));
  });

  router.get('/api/usage', () => usage.report());
  router.get('/api/health', () => readHealth(dataDir));
  router.get('/api/prompts', () => meta.value.prompts);
  router.post('/api/prompts', async (c) => {
    const body = await c.body();
    const prompt = {
      id: typeof body.id === 'string' ? body.id : crypto.randomUUID(),
      title: text(body.title, 'Title').trim().slice(0, 120),
      body: text(body.body, 'Prompt'),
    };
    meta.change((value) => {
      value.prompts = [...value.prompts.filter((entry) => entry.id !== prompt.id), prompt].sort((a, b) =>
        a.title.localeCompare(b.title),
      );
    });
    return prompt;
  });
  router.delete('/api/prompts/:id', (c) => {
    meta.change((value) => (value.prompts = value.prompts.filter((entry) => entry.id !== c.params.id)));
  });

  /* --------------------------------------------------------------- serving -- */

  const streams = new Set<ServerResponse>();
  const stream = (request: IncomingMessage, response: ServerResponse): void => {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    response.write('retry: 1000\n\n');
    const lastId = request.headers['last-event-id'];
    const unsubscribe = hub.subscribe(typeof lastId === 'string' ? lastId : undefined, (event) => {
      response.write(`id: ${event.id}\ndata: ${event.data}\n\n`);
    });
    const beat = setInterval(() => response.write(': ping\n\n'), HEARTBEAT_MS);
    streams.add(response);
    response.on('close', () => {
      clearInterval(beat);
      unsubscribe();
      streams.delete(response);
    });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    setSecurityHeaders(response);
    const url = URL.parse(request.url ?? '/', 'http://local');
    if (!url) throw new HttpError(400, 'Bad address.');
    const api = url.pathname.startsWith('/api/');
    if (!auth.local(request, api)) throw new HttpError(403, 'Requests from this origin are not allowed.');
    const method = request.method ?? 'GET';

    // The address with the token, as printed by `alran web`.
    if (url.pathname === '/login' && method === 'GET' && url.searchParams.has('token')) {
      if (!auth.acceptsToken(url.searchParams.get('token'))) {
        throw new HttpError(401, 'That token is not valid. Print the current address with `alran web url`.');
      }
      response.writeHead(303, { location: '/', 'set-cookie': auth.cookie(), 'cache-control': 'no-store' }).end();
      return;
    }
    if (url.pathname === '/api/login' && method === 'POST') {
      const body = await readJson(request, 4_096);
      if (!auth.acceptsToken(body.token)) throw new HttpError(401, 'That token is not valid.');
      response.setHeader('set-cookie', auth.cookie());
      sendJson(request, response, 200, { ok: true });
      return;
    }
    if (url.pathname === '/api/ping') {
      // Lets `alran web status` see that the port is answered by this program.
      sendJson(request, response, 200, { alranWeb: true });
      return;
    }
    if (!api) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Not allowed.');
      serveAsset(assetsDir, url.pathname, request, response);
      return;
    }
    if (!auth.signedIn(request)) throw new HttpError(401, 'Sign in with the token.');
    if (url.pathname === '/api/events' && method === 'GET') {
      stream(request, response);
      return;
    }
    if (url.pathname === '/api/logout' && method === 'POST') {
      response.setHeader('set-cookie', auth.clearedCookie());
      sendJson(request, response, 200, { ok: true });
      return;
    }
    const route = router.match(method, url.pathname);
    if (!route) throw new HttpError(404, 'Not found.');
    const result = await route.handler({
      params: route.params,
      query: url.searchParams,
      request,
      response,
      body: () => readJson(request),
    });
    sendJson(request, response, 200, result ?? { ok: true });
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      let status = 500;
      let code: string | undefined;
      if (error instanceof HttpError) status = error.status;
      else if (error instanceof NotFound) status = 404;
      else if (error instanceof Conflict) status = 409;
      else if (error instanceof NeedsLogin) [status, code] = [409, 'needs-login'];
      // ACP errors say what happened in `data`; "Internal error" alone helps nobody.
      const data = (error as { data?: unknown })?.data;
      const detail = typeof data === 'string' ? data : (data as { details?: unknown } | undefined)?.details;
      const message =
        (error instanceof Error ? error.message : String(error)) +
        (typeof detail === 'string' ? `: ${detail}` : '');
      if (status >= 500) log(`${request.method} ${request.url?.split('?')[0]}: ${message}`);
      if (response.headersSent) response.end();
      else sendJson(request, response, status, { error: message, ...(code ? { code } : {}) });
    });
  });

  boundPort = await listen(server, host, options.port);
  // Starting the agent and reading the newest sessions takes seconds: do it before anyone asks.
  void sessions.refresh().catch(() => undefined);

  // While somebody watches, look for what other processes do.
  let runSignature = '';
  const poll = setInterval(async () => {
    if (!hub.size && !meta.value.preferences.ntfyUrl) return;
    sessions.poll().catch(() => undefined);
    if (runs) {
      try {
        await runs.discover(meta.value.projects);
        const signature = JSON.stringify(
          runs.list().map(({ runId, status, proven, total, usd, stuck }) => [runId, status, proven, total, usd, stuck]),
        );
        if (runSignature && signature !== runSignature) hub.publish({ type: 'runs' });
        runSignature = signature;
      } catch (error) {
        log(`runs: ${String(error)}`);
      }
    }
  }, POLL_MS);
  poll.unref();
  takeOverSchedules(schedules, meta, log, options.scheduling?.autoStart !== false).catch((error: unknown) =>
    log(`schedules: ${String(error)}`),
  );

  const url = `http://${addressHost(host)}:${boundPort}/`;
  return {
    host,
    port: boundPort,
    token,
    url,
    close: async () => {
      clearInterval(poll);
      sessions.stop();
      for (const response of streams) response.end();
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    },
  };
}

/** The wanted port, or the next free one above it. */
async function listen(
  server: ReturnType<typeof createServer>,
  host: string,
  wanted: number,
): Promise<number> {
  for (let port = wanted; port < wanted + PORT_ATTEMPTS && port <= 65_535; port += 1) {
    const taken = await new Promise<boolean>((resolve, reject) => {
      const failed = (error: NodeJS.ErrnoException): void => {
        server.off('listening', ready);
        if (error.code === 'EADDRINUSE') resolve(true);
        else reject(error);
      };
      const ready = (): void => {
        server.off('error', failed);
        resolve(false);
      };
      server.once('error', failed);
      server.once('listening', ready);
      server.listen(port, host);
    });
    if (!taken) return (server.address() as { port: number }).port;
  }
  throw new Error(`No free port from ${wanted} to ${wanted + PORT_ATTEMPTS - 1}.`);
}

export { projectName };
