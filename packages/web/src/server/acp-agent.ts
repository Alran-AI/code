/**
 * The web server as an Agent Client Protocol client: it starts `alran acp` the
 * way an editor does and talks to it over stdio. There is no other way from the
 * web to sessions.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';

import * as acp from '@agentclientprotocol/sdk';

export interface AgentHandlers {
  update(sessionId: string, update: acp.SessionUpdate): void;
  extension(method: string, params: Record<string, unknown>): void;
  permission(
    params: acp.RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<acp.RequestPermissionResponse>;
  question(
    params: acp.CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<acp.CreateElicitationResponse>;
  /** The agent process ended; nothing it held is still true. */
  closed(reason: string): void;
}

export interface AgentOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly version: string;
  readonly handlers: AgentHandlers;
  readonly log: (line: string) => void;
}

const EXTENSION_NOTIFICATIONS = [
  'alran/session/current_session_update',
  'alran/session/queue_update',
  'alran/session/goal_update',
  'alran/session/delegation_update',
  'alran/session/output_rate_update',
];

interface Running {
  readonly child: ChildProcess;
  readonly agent: acp.ClientContext;
  readonly ready: Promise<acp.InitializeResponse>;
}

export class AcpAgent {
  private running: Running | undefined;
  private stopped = false;

  constructor(private readonly options: AgentOptions) {}

  get pid(): number | undefined {
    return this.running?.child.pid;
  }

  get protocolVersion(): number {
    return acp.PROTOCOL_VERSION;
  }

  async request<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    const running = await this.start();
    return (await running.agent.request(
      method,
      params,
      signal ? { cancellationSignal: signal } : undefined,
    )) as T;
  }

  async notify(method: string, params: unknown): Promise<void> {
    const running = await this.start();
    await running.agent.notify(method, params);
  }

  stop(): void {
    this.stopped = true;
    this.running?.child.kill('SIGTERM');
  }

  private async start(): Promise<Running> {
    if (this.stopped) throw new Error('The web server is stopping.');
    if (!this.running) this.running = this.launch();
    const running = this.running;
    await running.ready;
    return running;
  }

  private launch(): Running {
    const { command, cwd, env, handlers, log } = this.options;
    const [program = 'alran', ...args] = command;
    const child = spawn(program, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let tail = '';
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      tail = `${tail}${text}`.slice(-2_000);
      log(`[acp] ${text.trimEnd()}`);
    });
    const gone = (reason: string): void => {
      if (this.running?.child !== child) return;
      this.running = undefined;
      handlers.closed(reason);
    };
    child.on('error', (error) => gone(error.message));
    child.on('exit', (code, signal) => {
      const last = tail.trim().split('\n').at(-1) ?? '';
      gone(`alran acp ended (${signal ?? `exit ${String(code)}`})${last ? `: ${last}` : ''}`);
    });
    child.stdin.on('error', () => undefined);

    let app = acp
      .client({ name: 'alran-web' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        handlers.update(params.sessionId, params.update);
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) =>
        handlers.permission(params, signal),
      )
      .onRequest(acp.methods.client.elicitation.create, ({ params, signal }) =>
        handlers.question(params, signal),
      );
    for (const method of EXTENSION_NOTIFICATIONS) {
      app = app.onNotification(
        method,
        (value: unknown) => value as Record<string, unknown>,
        ({ params }) => handlers.extension(method, params),
      );
    }
    const connection = app.connect(
      acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ),
    );
    const ready = connection.agent
      .request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: 'alran-web', version: this.options.version },
        clientCapabilities: {
          elicitation: { form: {} },
          plan: {},
          _meta: { 'alran-code/extensions': { version: 1, notifications: true } },
        },
      })
      .catch((error: unknown) => {
        child.kill('SIGTERM');
        throw error;
      });
    return { child, agent: connection.agent, ready };
  }
}
