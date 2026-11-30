import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { basename, dirname } from 'node:path';

import {
  encodeSessionHostLine,
  parseSessionHostHeaderLine,
  SESSION_HOST_PROTOCOL_VERSION,
  type SessionHostControlRequest,
  type SessionHostDaemonInfo,
  type SessionHostHeader,
} from './protocol.js';
import { sessionHostSocketPath, SESSION_HOST_ENV_NAMES } from './paths.js';
import {
  SessionHostRegistry,
  type HostSessionRecord,
  type SessionHostRegistryOptions,
} from './registry.js';
import {
  createNodePtyFactory,
  HostedPtySession,
  NODE_PTY_UNAVAILABLE,
  type HostPtyModule,
  type HostPtyFactory,
} from './pty-host.js';
import { readSessionHostState } from './registry.js';

export interface SessionHostLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface SessionHostServerOptions {
  readonly dataDir: string;
  readonly version: string;
  /** Command pair used to spawn hosted session processes. */
  readonly spawnCommand: { readonly execPath: string; readonly cliEntry: string };
  /** Loaded node-pty module; undefined degrades session creation to a clear error. */
  readonly ptyModule?: HostPtyModule;
  readonly scrollbackBytes?: number;
  readonly heartbeatMs?: number;
  readonly logger?: SessionHostLogger;
  readonly nowMs?: () => number;
  readonly platform?: NodeJS.Platform;
  /** Kill grace used when stopping running sessions during daemon shutdown. */
  readonly stopGraceMs?: number;
}

export interface SessionHostServer {
  readonly socketPath: string;
  readonly daemonInfo: SessionHostDaemonInfo;
  start(): Promise<void>;
  /** Graceful: stop accepting, terminate sessions, close the socket. */
  stop(): Promise<void>;
  /** Test hook: sessions currently running in the host. */
  runningSessionIds(): string[];
}

interface RelayLink {
  readonly clientId: string;
  readonly socket: net.Socket;
  /** Reassigned on `switch`; the data handler must read it dynamically. */
  session: HostedPtySession;
  cols: number;
  rows: number;
  detach(): void;
}

interface ControlLink {
  readonly clientId: string;
  readonly socket: net.Socket;
  lineBuffer: string;
}

const HEADER_MAX_BYTES = 8 * 1024;
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_STOP_GRACE_MS = 10_000;

/** True when a previously recorded daemon is still alive (pid probe). */
export function isRecordedDaemonAlive(dataDir: string): boolean {
  const state = readSessionHostState(dataDir);
  if (!state) return false;
  try {
    process.kill(state.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createSessionHostServer(options: SessionHostServerOptions): SessionHostServer {
  const logger = options.logger;
  const nowMs = options.nowMs ?? Date.now;
  const platform = options.platform ?? process.platform;
  const socketPath = sessionHostSocketPath(options.dataDir);
  const registry = new SessionHostRegistry({
    dataDir: options.dataDir,
    nowMs,
    logger,
  } satisfies SessionHostRegistryOptions);
  const ptyFactory: HostPtyFactory = createNodePtyFactory(options.ptyModule);
  const startedAt = nowMs();
  const daemonInfo: SessionHostDaemonInfo = {
    version: options.version,
    pid: process.pid,
    startedAt,
    platform,
  };

  const hostedSessions = new Map<string, HostedPtySession>();
  const relays = new Map<string, RelayLink>();
  const relayClientsBySession = new Map<string, Set<string>>();
  let server: net.Server | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let stopping = false;
  let stopPromise: Promise<void> | undefined;

  const daemonStateInfo = () => ({
    pid: daemonInfo.pid,
    version: daemonInfo.version,
    startedAt: daemonInfo.startedAt,
    socketPath,
    platform,
  });

  const persist = (): void => registry.persistBestEffort(daemonStateInfo());

  function relaySockets(sessionId: string): Iterable<net.Socket> {
    const clients = relayClientsBySession.get(sessionId);
    if (!clients) return [];
    return [...clients].map((clientId) => relays.get(clientId)?.socket).filter(Boolean) as net.Socket[];
  }

  function fanOut(sessionId: string, data: Buffer): void {
    for (const socket of relaySockets(sessionId)) {
      if (socket.destroyed) continue;
      try {
        socket.write(data);
      } catch {
        // The socket close handler unwires the relay.
      }
    }
  }

  function registerRelay(relay: RelayLink): void {
    relays.set(relay.clientId, relay);
    const sessionId = relay.session.sessionId;
    let clients = relayClientsBySession.get(sessionId);
    if (!clients) {
      clients = new Set();
      relayClientsBySession.set(sessionId, clients);
    }
    clients.add(relay.clientId);
    registry.setClients(sessionId, clients.size);
    persist();
  }

  function unregisterRelay(relay: RelayLink): void {
    const sessionId = relay.session.sessionId;
    const current = relays.get(relay.clientId);
    if (current === relay) relays.delete(relay.clientId);
    const clients = relayClientsBySession.get(sessionId);
    if (clients) {
      clients.delete(relay.clientId);
      if (clients.size === 0) relayClientsBySession.delete(sessionId);
    }
    // Keep the registry's client count honest; list/stop rely on it.
    registry.setClients(sessionId, relayClientsBySession.get(sessionId)?.size ?? 0);
    relay.session.resumeForClient();
  }

  function createRelay(socket: net.Socket, clientId: string, session: HostedPtySession, cols: number, rows: number): RelayLink {
    let live = true;
    const link: RelayLink = {
      clientId,
      socket,
      session,
      cols,
      rows,
      detach: () => {
        if (!live) return;
        live = false;
        unregisterRelay(link);
        socket.end();
      },
    };
    socket.on('data', (data: Buffer) => {
      if (!live) return;
      link.session.write(data.toString('utf8'));
    });
    const onGone = (): void => {
      if (!live) return;
      live = false;
      unregisterRelay(link);
    };
    socket.on('close', onGone);
    socket.on('error', onGone);
    return link;
  }

  function bindRelayToSession(relay: RelayLink, session: HostedPtySession): void {
    const previous = relays.get(relay.clientId);
    if (previous && previous !== relay) previous.detach();
    relay.session = session;
    registerRelay(relay);
    session.pauseForClient();
    const label = registry.get(session.sessionId)?.label;
    relay.socket.write(encodeSessionHostLine({ ok: true, sessionId: session.sessionId, ...(label ? { label } : {}) }));
    replayScrollback(relay, session);
  }

  function replayScrollback(relay: RelayLink, session: HostedPtySession): void {
    const tail = session.scrollback.snapshot();
    if (tail.length === 0) {
      session.resumeForClient();
      return;
    }
    relay.socket.write(tail, () => {
      session.resumeForClient();
    });
    // Belt and braces: never leave a session paused behind a lost write callback.
    const timer = setTimeout(() => session.resumeForClient(), 2_000);
    timer.unref?.();
  }

  function createHostedSession(
    create: { readonly cwd?: string; readonly args: readonly string[]; readonly label?: string },
    cols: number,
    rows: number,
    term?: string,
  ): HostedPtySession {
    const record = registry.createSession({
      args: create.args,
      cwd: create.cwd ?? process.cwd(),
      ...(create.label ? { label: create.label } : {}),
    });
    if (!record.label) registry.setLabel(record.id, basename(record.cwd) || record.cwd);
    const env = sessionSpawnEnvironment(record.id, socketPath);
    const session = new HostedPtySession({
      sessionId: record.id,
      spawn: ptyFactory,
      file: options.spawnCommand.execPath,
      args: [options.spawnCommand.cliEntry, ...create.args],
      cwd: record.cwd,
      env,
      cols,
      rows,
      ...(term ? { term } : {}),
      ...(options.scrollbackBytes ? { scrollbackBytes: options.scrollbackBytes } : {}),
      onData: (data) => fanOut(record.id, data),
      onExit: (event) => onSessionExit(record.id, event.exitCode),
    });
    hostedSessions.set(record.id, session);
    registry.setPid(record.id, session.pid);
    persist();
    return session;
  }

  function onSessionExit(sessionId: string, exitCode: number | null): void {
    if (hostedSessions.delete(sessionId)) {
      const stopped = registry.stopSession(sessionId, exitCode);
      const clients = relayClientsBySession.get(sessionId) ?? new Set<string>();
      relayClientsBySession.delete(sessionId);
      for (const clientId of clients) relays.get(clientId)?.detach();
      persist();
      logger?.info({ sessionId, exitCode, stopped: Boolean(stopped) }, 'hosted session exited');
      if (stopping && hostedSessions.size === 0 && relays.size === 0) {
        void doStop().catch((error) => logger?.error({ error }, 'daemon stop failed'));
      }
    }
  }

  function stopSession(sessionId: string, force: boolean): boolean {
    const session = hostedSessions.get(sessionId);
    if (!session) return false;
    session.kill(force ? 'SIGKILL' : 'SIGTERM');
    return true;
  }

  function stopAllSessions(force: boolean): Promise<void> {
    const targets = [...hostedSessions.values()];
    if (targets.length === 0) return Promise.resolve();
    targets.forEach((session) => session.kill(force ? 'SIGKILL' : 'SIGTERM'));
    if (force) return Promise.resolve();
    const graceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    return new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (hostedSessions.size === 0) {
          clearInterval(poll);
          resolve();
        }
      }, 100);
      const grace = setTimeout(() => {
        clearInterval(poll);
        [...hostedSessions.values()].forEach((session) => session.kill('SIGKILL'));
        resolve();
      }, graceMs);
      poll.unref?.();
      grace.unref?.();
    });
  }

  function sendControlReply(socket: net.Socket, reply: unknown): void {
    if (socket.destroyed) return;
    try {
      socket.write(encodeSessionHostLine(reply));
    } catch {
      // The peer is gone; the close handler owns cleanup.
    }
  }

  async function handleControlRequest(
    socket: net.Socket,
    request: SessionHostControlRequest,
  ): Promise<void> {
    const base = { id: request.id };
    switch (request.op) {
      case 'hello':
        sendControlReply(socket, { ...base, op: 'hello', ok: true, daemon: daemonInfo });
        return;
      case 'ping':
        sendControlReply(socket, { ...base, op: 'ping', ok: true });
        return;
      case 'status':
        sendControlReply(socket, {
          ...base,
          op: 'status',
          ok: true,
          state: registry.state(daemonStateInfo()),
        });
        return;
      case 'list':
        sendControlReply(socket, { ...base, op: 'list', ok: true, sessions: registry.listSessions() });
        return;
      case 'stop': {
        const found = stopSession(request.sessionId, request.force === true);
        sendControlReply(
          socket,
          found
            ? { ...base, op: 'stop', ok: true, sessionId: request.sessionId }
            : { ...base, op: 'stop', ok: false, error: 'session not found' },
        );
        return;
      }
      case 'label': {
        registry.setLabel(request.sessionId, request.label);
        persist();
        sendControlReply(socket, { ...base, op: 'label', ok: true, sessionId: request.sessionId });
        return;
      }
      case 'resize': {
        const relay = relays.get(request.clientId);
        if (!relay) {
          sendControlReply(socket, { ...base, op: 'resize', ok: false, error: 'unknown client' });
          return;
        }
        relay.cols = Math.max(1, Math.floor(request.cols));
        relay.rows = Math.max(1, Math.floor(request.rows));
        relay.session.resize(relay.cols, relay.rows);
        sendControlReply(socket, { ...base, op: 'resize', ok: true });
        return;
      }
      case 'switch': {
        const byClient = request.clientId ? relays.get(request.clientId) : undefined;
        const attachedToSource = request.fromSessionId
          ? [...(relayClientsBySession.get(request.fromSessionId) ?? [])]
              .map((id) => relays.get(id))
              .find((candidate) => Boolean(candidate))
          : undefined;
        const relay = byClient ?? attachedToSource;
        const target = hostedSessions.get(request.sessionId);
        if (!relay || !target) {
          sendControlReply(socket, { ...base, op: 'switch', ok: false, error: 'session or client not found' });
          return;
        }
        const from = relay.session;
        if (from === target) {
          sendControlReply(socket, { ...base, op: 'switch', ok: true, sessionId: target.sessionId });
          return;
        }
        // Unbind from the old session (it keeps running, detached) and rebind the
        // same socket to the target with a fresh replay plus a redraw resize.
        // No acknowledgement line is written: the relay is already in raw mode.
        unregisterRelay(relay);
        relay.session = target;
        registerRelay(relay);
        target.pauseForClient();
        replayScrollback(relay, target);
        target.resize(relay.cols, relay.rows);
        void from;
        sendControlReply(socket, { ...base, op: 'switch', ok: true, sessionId: target.sessionId });
        return;
      }
      case 'detach': {
        const relay = relays.get(request.clientId);
        if (!relay) {
          sendControlReply(socket, { ...base, op: 'detach', ok: false, error: 'unknown client' });
          return;
        }
        sendControlReply(socket, { ...base, op: 'detach', ok: true });
        relay.detach();
        return;
      }
      case 'shutdown': {
        sendControlReply(socket, { ...base, op: 'shutdown', ok: true });
        socket.end();
        void doStop().then(() => {
          process.exitCode = 0;
          process.exit(0);
        });
        return;
      }
      default:
        sendControlReply(socket, { ...base, ok: false, error: 'unknown op' });
    }
  }

  function onConnection(socket: net.Socket): void {
    if (stopping) {
      socket.end();
      return;
    }
    let headerConsumed = false;
    let lineBuffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (headerConsumed) return; // raw relay mode: data is handled by the relay wiring
      lineBuffer += chunk;
      const newline = lineBuffer.indexOf('\n');
      if (newline < 0) {
        if (Buffer.byteLength(lineBuffer, 'utf8') > HEADER_MAX_BYTES) socket.end();
        return;
      }
      const headerLine = lineBuffer.slice(0, newline);
      const remainder = lineBuffer.slice(newline + 1);
      lineBuffer = '';
      headerConsumed = true;
      // From here on this socket speaks raw: the relay wiring handles data, and
      // this header reader simply stops looking for lines.
      const header: SessionHostHeader | undefined = parseSessionHostHeaderLine(headerLine);
      if (!header) {
        socket.end();
        return;
      }
      void handleHeader(socket, header, remainder).catch((error) => {
        logger?.warn({ error }, 'session host connection setup failed');
        socket.end();
      });
    });
    socket.on('error', () => undefined);
  }

  async function handleHeader(socket: net.Socket, header: SessionHostHeader, remainder: string): Promise<void> {
    if (header.op === 'hello') {
      const control: ControlLink = {
        clientId: header.clientId ?? randomUUID(),
        socket,
        lineBuffer: '',
      };
      control.socket.on('data', (chunk: string) => {
        control.lineBuffer += chunk;
        let newline: number;
        while ((newline = control.lineBuffer.indexOf('\n')) >= 0) {
          const line = control.lineBuffer.slice(0, newline);
          control.lineBuffer = control.lineBuffer.slice(newline + 1);
          if (!line.trim()) continue;
          let request: SessionHostControlRequest;
          try {
            request = JSON.parse(line) as SessionHostControlRequest;
          } catch {
            continue;
          }
          void handleControlRequest(control.socket, request).catch((error) => {
            logger?.warn({ error, op: request.op }, 'control request failed');
          });
        }
      });
      control.socket.on('error', () => undefined);
      sendControlReply(socket, {
        id: 0,
        op: 'hello',
        ok: true,
        daemon: daemonInfo,
        protocol: SESSION_HOST_PROTOCOL_VERSION,
      });
      return;
    }

    // op === 'attach'
    let session: HostedPtySession | undefined;
    if (header.sessionId) {
      const record = registry.get(header.sessionId);
      session = hostedSessions.get(header.sessionId);
      if (!session || !record || record.status !== 'running') {
        socket.write(encodeSessionHostLine({ ok: false, error: 'session not found' }));
        socket.end();
        return;
      }
    } else if (header.create) {
      try {
        session = createHostedSession(header.create, header.cols, header.rows, header.term);
      } catch (error) {
        const message = error instanceof Error ? error.message : NODE_PTY_UNAVAILABLE;
        socket.write(encodeSessionHostLine({ ok: false, error: message }));
        socket.end();
        return;
      }
    } else {
      socket.write(encodeSessionHostLine({ ok: false, error: 'no session selected' }));
      socket.end();
      return;
    }

    const relay = createRelay(socket, header.clientId, session, header.cols, header.rows);
    bindRelayToSession(relay, session);
    if (remainder) session.write(remainder);
  }

  async function start(): Promise<void> {
    mkdirSync(dirname(socketPath), { recursive: true });
    if (existsSync(socketPath) && !isRecordedDaemonAlive(options.dataDir)) {
      rmSync(socketPath);
    }
    const serverToRun = net.createServer(onConnection);
    await listenOrSteal(serverToRun, socketPath, options.dataDir);
    server = serverToRun;
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // Best effort; the path lives under the user's data dir.
    }
    persist();
    heartbeatTimer = setInterval(
      () => {
        registry.touchHeartbeat();
        persist();
      },
      options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    );
    heartbeatTimer.unref?.();
    logger?.info({ socketPath }, 'session host listening');
  }

  function stop(): Promise<void> {
    stopPromise ??= doStop();
    return stopPromise;
  }

  async function doStop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    await stopAllSessions(false);
    relays.forEach((relay) => relay.detach());
    if (server) {
      server.close();
      (server as net.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => {
        const once = (): void => {
          server?.off('close', once);
          resolve();
        };
        server?.once('close', once);
        setTimeout(once, 1_000).unref?.();
      });
      server = undefined;
    }
    try {
      if (existsSync(socketPath)) rmSync(socketPath);
    } catch {
      // Stale socket cleanup is best effort.
    }
    logger?.info({}, 'session host stopped');
  }

  return {
    socketPath,
    daemonInfo,
    start,
    stop,
    runningSessionIds: () => [...hostedSessions.keys()],
  };

  function sessionSpawnEnvironment(sessionId: string, hostSocketPath: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of SESSION_HOST_ENV_NAMES) delete env[name];
    env.ALRAN_BG_HOSTED = '1';
    env.ALRAN_BG_SESSION_ID = sessionId;
    env.ALRAN_BG_DAEMON_SOCKET = hostSocketPath;
    return env;
  }
}

/**
 * Listen on the socket; if a concurrent daemon grabbed it first, drop out.
 * Returns true when this instance owns the socket.
 */
async function listenOrSteal(server: net.Server, socketPath: string, dataDir: string): Promise<void> {
  const attempt = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        if ((error as Error & { code?: string }).code === 'EADDRINUSE') {
          // A concurrent starter won the race; treat as "already running".
          server.removeAllListeners();
          reject(Object.assign(new Error('session host already running'), { code: 'EADDRINUSE' }));
          return;
        }
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(socketPath);
    });
  try {
    await attempt();
  } catch (error) {
    if ((error as { code?: string }).code === 'EADDRINUSE' && !isRecordedDaemonAlive(dataDir)) {
      // Stale socket file with a dead pid: remove and try once more.
      try {
        rmSync(socketPath);
      } catch {
        // Ignore.
      }
      await attempt();
    } else {
      throw error;
    }
  }
}
