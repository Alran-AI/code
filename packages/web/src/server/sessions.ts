/**
 * Sessions of this machine as the web shows them. Everything about a session
 * comes from and goes to ACP; this keeps the live picture of the ones that are
 * open and tells browsers what changes.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as acp from '@agentclientprotocol/sdk';

import type {
  Catalog,
  ConfigOption,
  NewSessionBody,
  PermissionRequest,
  PromptBody,
  QuestionField,
  QuestionRequest,
  SessionState,
  SessionStatus,
  SessionSummary,
  Snapshot,
  SubAgent,
  TextEntry,
} from '../shared/protocol.js';
import { AcpAgent, type AgentHandlers, type AgentOptions } from './acp-agent.js';
import type { EventHub } from './events.js';
import type { MetaStore } from './meta.js';
import { Transcript, type TranscriptOp } from './transcript.js';

interface Listed {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt: number;
  createdAt?: number;
  status?: string;
  errorMessage?: string;
  model?: string;
}

interface Live {
  readonly id: string;
  cwd: string;
  transcript: Transcript;
  rev: number;
  attached: boolean;
  loading: Promise<void> | undefined;
  /** While history is replayed, changes are collected and not sent one by one. */
  replaying: boolean;
  state: SessionState;
  /** `updatedAt` of the listing this transcript was read at. */
  seen: number;
  /** A turn of ours has just run; the listing has not been read since. */
  ownTurn: boolean;
  /** When somebody last looked. */
  viewedAt: number;
}

interface Waiting<R> {
  readonly sessionId: string;
  readonly answer: (response: R) => void;
}

export interface SessionsOptions {
  readonly agent: Omit<AgentOptions, 'handlers'>;
  readonly hub: EventHub;
  readonly meta: MetaStore;
  readonly uploadsDir: string;
  readonly notify: (title: string, body: string, sessionId: string) => void;
}

/**
 * Whether steering was refused because the Turn had ended: ACP says "invalid
 * params" when it knows, the runtime rejects the delivery when it only just did.
 */
function turnWasOver(error: unknown): boolean {
  const { code, data } = error as { code?: number; data?: { details?: unknown } };
  return code === -32602 || /Turn was rejected/u.test(String(data?.details ?? ''));
}

export class NeedsLogin extends Error {
  constructor() {
    super('Sign in first: run `alran login` in a terminal.');
  }
}

export class NotFound extends Error {}
export class Conflict extends Error {}

const ATTACHED_LIMIT = 24;
const VIEW_WINDOW_MS = 30_000;
const PROMPT_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export const projectName = (cwd: string): string => path.basename(cwd) || cwd;

export class Sessions {
  readonly agent: AcpAgent;
  private readonly live = new Map<string, Live>();
  private readonly permissions = new Map<string, Waiting<acp.RequestPermissionResponse>>();
  private readonly questions = new Map<string, Waiting<acp.CreateElicitationResponse>>();
  private listed = new Map<string, Listed>();
  private listing: Promise<void> | undefined;
  private listedAt = 0;
  private listSignature = '';
  needsLogin = false;

  constructor(private readonly options: SessionsOptions) {
    const handlers: AgentHandlers = {
      update: (sessionId, update) => this.onUpdate(sessionId, update),
      extension: (method, params) => this.onExtension(method, params),
      permission: (params, signal) => this.onPermission(params, signal),
      question: (params, signal) => this.onQuestion(params, signal),
      closed: (reason) => this.onClosed(reason),
    };
    this.agent = new AcpAgent({ ...options.agent, handlers });
  }

  private async call<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
    try {
      const result = await this.agent.request<T>(method, params, signal);
      this.needsLogin = false;
      return result;
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === -32000) {
        this.needsLogin = true;
        throw new NeedsLogin();
      }
      if (code === -32002) throw new NotFound('This session does not exist any more.');
      throw error;
    }
  }

  /* -------------------------------------------------------------- listing -- */

  async refresh(maxAgeMs = 0): Promise<void> {
    if (this.listing) return this.listing;
    if (Date.now() - this.listedAt <= maxAgeMs) return;
    this.listing = this.readList().finally(() => (this.listing = undefined));
    return this.listing;
  }

  private async readList(): Promise<void> {
    const next = new Map<string, Listed>();
    let cursor: string | undefined;
    do {
      const page: acp.ListSessionsResponse = await this.call(acp.methods.agent.session.list, {
        ...(cursor ? { cursor } : {}),
      });
      for (const info of page.sessions) {
        const meta = (info._meta?.['alran-code/session'] ?? {}) as {
          status?: string;
          errorMessage?: string;
          createdAt?: string;
          model?: { modelId?: string };
        };
        next.set(info.sessionId, {
          sessionId: info.sessionId,
          cwd: info.cwd,
          ...(info.title ? { title: info.title } : {}),
          updatedAt: info.updatedAt ? Date.parse(info.updatedAt) : 0,
          ...(meta.createdAt ? { createdAt: Date.parse(meta.createdAt) } : {}),
          ...(meta.status ? { status: meta.status } : {}),
          ...(meta.errorMessage ? { errorMessage: meta.errorMessage } : {}),
          ...(meta.model?.modelId ? { model: meta.model.modelId } : {}),
        });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const before = this.listed;
    this.listed = next;
    this.listedAt = Date.now();
    this.options.meta.seeProjects([...next.values()].map((entry) => entry.cwd));
    // Work in another process: tell when it ends, and read it again when it moved.
    for (const entry of next.values()) {
      const old = before.get(entry.sessionId);
      const live = this.live.get(entry.sessionId);
      if (live?.state.steerable || live?.ownTurn) continue;
      if (old?.status === 'started' && entry.status !== 'started') {
        this.options.notify(this.titleOf(entry), 'Finished in another window', entry.sessionId);
      }
      if (
        live?.attached &&
        !live.loading &&
        entry.updatedAt > live.seen &&
        Date.now() - live.viewedAt < VIEW_WINDOW_MS
      ) {
        void this.load(live).catch(() => undefined);
      }
    }
    this.publishListIfChanged();
  }

  private titleOf(entry: Listed): string {
    return this.options.meta.value.sessions[entry.sessionId]?.title ?? entry.title ?? 'New session';
  }

  private summaryOf(entry: Listed): SessionSummary {
    const mark = this.options.meta.value.sessions[entry.sessionId];
    const live = this.live.get(entry.sessionId);
    const external = entry.status === 'started' && !live?.state.steerable;
    const waiting = Boolean(live && (live.state.permissions.length || live.state.questions.length));
    let status: SessionStatus = 'done';
    if (waiting) status = 'needs-you';
    else if (live?.state.running || external) status = 'running';
    else if (entry.status === 'error' || entry.status === 'interrupted') status = 'failed';
    else if (!entry.title && (!entry.status || entry.status === 'idle')) status = 'idle';
    return {
      id: entry.sessionId,
      cwd: entry.cwd,
      project: projectName(entry.cwd),
      title: this.titleOf(entry),
      updatedAt: entry.updatedAt,
      ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
      status,
      external,
      pinned: Boolean(mark?.pinned),
      archived: Boolean(mark?.archived),
      ...(status === 'failed' && entry.errorMessage ? { error: entry.errorMessage } : {}),
      ...(entry.model ? { model: entry.model } : {}),
    };
  }

  summaries(): SessionSummary[] {
    return [...this.listed.values()]
      .map((entry) => this.summaryOf(entry))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async list(): Promise<SessionSummary[]> {
    await this.refresh(1_000);
    return this.summaries();
  }

  private publishListIfChanged(): void {
    const signature = JSON.stringify(this.summaries());
    if (signature === this.listSignature) return;
    this.listSignature = signature;
    this.options.hub.publish({ type: 'sessions' });
  }

  /** Called on a timer while a browser is connected. */
  async poll(): Promise<void> {
    await this.refresh(2_500);
  }

  private async entry(sessionId: string): Promise<Listed> {
    let entry = this.listed.get(sessionId);
    if (!entry) {
      await this.refresh();
      entry = this.listed.get(sessionId);
    }
    if (!entry) throw new NotFound('This session does not exist any more.');
    return entry;
  }

  /* ----------------------------------------------------------------- live -- */

  private make(id: string, cwd: string): Live {
    const live: Live = {
      id,
      cwd,
      transcript: new Transcript(Date.now),
      rev: 0,
      attached: false,
      loading: undefined,
      replaying: false,
      seen: 0,
      ownTurn: false,
      viewedAt: Date.now(),
      state: {
        running: false,
        steerable: false,
        external: false,
        loading: false,
        modes: { current: 'default', available: [] },
        config: [],
        commands: [],
        permissions: [],
        questions: [],
        queue: [],
        agents: [],
        todos: [],
      },
    };
    this.live.set(id, live);
    return live;
  }

  private emit(live: Live, ops: readonly TranscriptOp[]): void {
    if (live.replaying) return;
    for (const op of ops) {
      live.rev += 1;
      this.options.hub.publish({ ...op, sessionId: live.id, rev: live.rev });
    }
  }

  private changed(live: Live): void {
    live.state.todos = live.transcript.todos;
    if (live.replaying) return;
    live.rev += 1;
    this.options.hub.publish({ type: 'state', sessionId: live.id, rev: live.rev, state: live.state });
  }

  private onUpdate(sessionId: string, update: acp.SessionUpdate): void {
    const live = this.live.get(sessionId);
    if (!live) return;
    if (update.sessionUpdate === 'available_commands_update') {
      live.state.commands = update.availableCommands.map((command) => ({
        name: command.name,
        description: command.description,
        ...(command.input && 'hint' in command.input ? { hint: command.input.hint } : {}),
      }));
      this.changed(live);
      return;
    }
    if (update.sessionUpdate === 'config_option_update') {
      live.state.config = configOptions(update.configOptions);
      this.changed(live);
      return;
    }
    if (update.sessionUpdate === 'current_mode_update') {
      live.state.modes = { ...live.state.modes, current: update.currentModeId };
      this.changed(live);
      return;
    }
    if (update.sessionUpdate === 'usage_update') {
      live.state.context = {
        used: update.used,
        size: update.size,
        ...(update.cost ? { costUsd: update.cost.amount } : {}),
      };
      this.changed(live);
      return;
    }
    if (update.sessionUpdate === 'session_info_update') {
      const entry = this.listed.get(sessionId);
      if (entry && update.title) {
        entry.title = update.title;
        this.publishListIfChanged();
      }
      return;
    }
    const todos = live.transcript.todos;
    this.emit(live, live.transcript.apply(update));
    if (live.transcript.todos !== todos) this.changed(live);
  }

  private onExtension(method: string, params: Record<string, unknown>): void {
    const live = typeof params.sessionId === 'string' ? this.live.get(params.sessionId) : undefined;
    if (!live) return;
    if (method === 'alran/session/delegation_update') {
      const snapshot = params.snapshot as { members?: Record<string, unknown>[] } | undefined;
      live.state.agents = (snapshot?.members ?? []).map(
        (member): SubAgent => ({
          sessionId: String(member.sessionId),
          parentSessionId: String(member.parentSessionId),
          name: String(member.agentName ?? 'agent'),
          task: String(member.task ?? ''),
          status: String(member.status),
          ...(typeof member.createdAtMs === 'number' ? { startedAt: member.createdAtMs } : {}),
          ...(typeof member.updatedAtMs === 'number' ? { updatedAt: member.updatedAtMs } : {}),
          ...(typeof member.errorMessage === 'string' ? { error: member.errorMessage } : {}),
        }),
      );
      this.changed(live);
    } else if (method === 'alran/session/output_rate_update') {
      const rate = Number(params.tokensPerSecond);
      if (!Number.isFinite(rate)) return;
      live.state.tokensPerSecond = rate;
      this.changed(live);
    }
  }

  private onClosed(reason: string): void {
    for (const waiting of this.permissions.values()) {
      waiting.answer({ outcome: { outcome: 'cancelled' } });
    }
    for (const waiting of this.questions.values()) waiting.answer({ action: 'cancel' });
    this.permissions.clear();
    this.questions.clear();
    for (const live of this.live.values()) {
      const wasRunning = live.state.running;
      live.attached = false;
      live.state.running = false;
      live.state.steerable = false;
      live.state.permissions = [];
      live.state.questions = [];
      if (wasRunning) this.emit(live, [live.transcript.notice(reason, 'error')]);
      this.changed(live);
    }
    this.publishListIfChanged();
  }

  /* --------------------------------------------------- questions for you -- */

  private waitFor<R>(
    map: Map<string, Waiting<R>>,
    sessionId: string,
    signal: AbortSignal,
    cancelled: R,
    add: (live: Live, id: string) => void,
    drop: (live: Live, id: string) => void,
  ): Promise<R> {
    const live = this.live.get(sessionId);
    if (!live || signal.aborted) return Promise.resolve(cancelled);
    const id = randomUUID();
    return new Promise<R>((resolve) => {
      const answer = (response: R): void => {
        if (!map.delete(id)) return;
        signal.removeEventListener('abort', abort);
        drop(live, id);
        this.changed(live);
        this.publishListIfChanged();
        resolve(response);
      };
      const abort = (): void => answer(cancelled);
      map.set(id, { sessionId, answer });
      signal.addEventListener('abort', abort, { once: true });
      add(live, id);
      this.changed(live);
      this.publishListIfChanged();
    });
  }

  private onPermission(
    params: acp.RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<acp.RequestPermissionResponse> {
    const call = params.toolCall as acp.ToolCallUpdate & { name?: string };
    return this.waitFor(
      this.permissions,
      params.sessionId,
      signal,
      { outcome: { outcome: 'cancelled' } },
      (live, id) => {
        const request: PermissionRequest = {
          id,
          sessionId: live.id,
          title: call.title ?? call.name ?? 'Tool call',
          ...(call.name ? { toolName: call.name } : {}),
          ...(call.rawInput === undefined ? {} : { input: call.rawInput }),
          options: params.options.map((option) => ({
            id: option.optionId,
            name: option.name,
            kind: option.kind,
          })),
        };
        live.state.permissions = [...live.state.permissions, request];
        const listed = this.listed.get(live.id);
        this.options.notify(
          listed ? this.titleOf(listed) : 'A session',
          `Needs your permission: ${request.title}`,
          live.id,
        );
      },
      (live, id) => {
        live.state.permissions = live.state.permissions.filter((request) => request.id !== id);
      },
    );
  }

  private onQuestion(
    params: acp.CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<acp.CreateElicitationResponse> {
    const form = params as acp.CreateElicitationRequest & {
      sessionId?: string;
      requestedSchema?: acp.ElicitationSchema;
    };
    return this.waitFor<acp.CreateElicitationResponse>(
      this.questions,
      form.sessionId ?? '',
      signal,
      { action: 'cancel' },
      (live, id) => {
        const request: QuestionRequest = {
          id,
          sessionId: live.id,
          message: params.message,
          fields: questionFields(form.requestedSchema),
        };
        live.state.questions = [...live.state.questions, request];
        this.options.notify('Alran has a question', params.message, live.id);
      },
      (live, id) => {
        live.state.questions = live.state.questions.filter((request) => request.id !== id);
      },
    );
  }

  answerPermission(sessionId: string, requestId: string, optionId: string | undefined): void {
    const waiting = this.permissions.get(requestId);
    if (!waiting || waiting.sessionId !== sessionId) {
      throw new Conflict('This request was answered or withdrawn already.');
    }
    waiting.answer(
      optionId
        ? { outcome: { outcome: 'selected', optionId } }
        : { outcome: { outcome: 'cancelled' } },
    );
  }

  answerQuestion(
    sessionId: string,
    requestId: string,
    content: Record<string, string | string[]> | undefined,
  ): void {
    const waiting = this.questions.get(requestId);
    if (!waiting || waiting.sessionId !== sessionId) {
      throw new Conflict('This question was answered or withdrawn already.');
    }
    waiting.answer(content ? { action: 'accept', content } : { action: 'cancel' });
  }

  /* -------------------------------------------------------------- opening -- */

  private applyControl(
    live: Live,
    control: { modes?: acp.SessionModeState | null; configOptions?: acp.SessionConfigOption[] | null },
  ): void {
    if (control.modes) {
      live.state.modes = {
        current: control.modes.currentModeId,
        available: control.modes.availableModes.map(({ id, name }) => ({ id, name })),
      };
    }
    if (control.configOptions) live.state.config = configOptions(control.configOptions);
  }

  private load(live: Live): Promise<void> {
    if (live.loading) return live.loading;
    live.loading = (async () => {
      const entry = await this.entry(live.id);
      const previous = live.transcript;
      live.transcript = new Transcript(Date.now);
      live.transcript.replaying = true;
      live.replaying = true;
      live.state.loading = true;
      try {
        const control = await this.call<acp.LoadSessionResponse>(acp.methods.agent.session.load, {
          sessionId: live.id,
          cwd: entry.cwd,
          mcpServers: [],
        });
        live.cwd = entry.cwd;
        live.attached = true;
        live.seen = entry.updatedAt;
        this.applyControl(live, control);
      } catch (error) {
        live.transcript = previous;
        throw error;
      } finally {
        live.transcript.replaying = false;
        live.replaying = false;
        live.state.loading = false;
      }
      live.state.todos = live.transcript.todos;
      live.rev += 1;
      this.options.hub.publish({ type: 'reset', sessionId: live.id, rev: live.rev });
      void this.readContext(live).catch(() => undefined);
    })().finally(() => (live.loading = undefined));
    return live.loading;
  }

  private async readContext(live: Live): Promise<void> {
    const usage = await this.call<{ context: { used: number; size: number } | null }>(
      'alran/session/usage',
      { sessionId: live.id },
    );
    if (usage.context && !live.state.context) {
      live.state.context = usage.context;
      this.changed(live);
    }
  }

  private async attach(sessionId: string): Promise<Live> {
    const entry = await this.entry(sessionId);
    const live = this.live.get(sessionId) ?? this.make(sessionId, entry.cwd);
    live.viewedAt = Date.now();
    const stale = !live.state.steerable && !live.ownTurn && entry.updatedAt > live.seen;
    if (!live.attached || stale || live.loading) await this.load(live);
    void this.release().catch(() => undefined);
    return live;
  }

  /** Sessions nobody has looked at for a while are closed again, oldest first. */
  private async release(): Promise<void> {
    const idle = [...this.live.values()]
      .filter((live) => live.attached && !live.state.running && !live.loading)
      .sort((a, b) => a.viewedAt - b.viewedAt);
    const excess = [...this.live.values()].filter((live) => live.attached).length - ATTACHED_LIMIT;
    for (const live of idle.slice(0, Math.max(0, excess))) await this.close(live.id);
  }

  async close(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return;
    this.live.delete(sessionId);
    if (live.attached) await this.call(acp.methods.agent.session.close, { sessionId });
  }

  async snapshot(sessionId: string): Promise<Snapshot> {
    const live = await this.attach(sessionId);
    const entry = this.listed.get(sessionId);
    live.state.external = entry?.status === 'started' && !live.state.steerable;
    return {
      sessionId,
      cwd: live.cwd,
      rev: live.rev,
      entries: live.transcript.entries,
      state: live.state,
    };
  }

  /* ------------------------------------------------------------- creating -- */

  async create(body: NewSessionBody): Promise<string> {
    const created = await this.call<acp.NewSessionResponse>(acp.methods.agent.session.new, {
      cwd: body.cwd,
      mcpServers: [],
    });
    const live = this.make(created.sessionId, body.cwd);
    live.attached = true;
    this.applyControl(live, created);
    this.listed.set(created.sessionId, {
      sessionId: created.sessionId,
      cwd: body.cwd,
      updatedAt: Date.now(),
      createdAt: Date.now(),
    });
    live.seen = Date.now();
    this.options.meta.seeProjects([body.cwd]);
    if (body.permissionMode) await this.setConfig(live.id, 'permissionMode', body.permissionMode);
    if (body.model) await this.setConfig(live.id, 'model', body.model);
    if (body.effort) await this.setConfig(live.id, 'thinkingEffort', body.effort);
    if (body.plan) await this.setMode(live.id, 'plan');
    this.publishListIfChanged();
    if (body.prompt) await this.prompt(live.id, body.prompt);
    return live.id;
  }

  async setConfig(sessionId: string, configId: string, value: string): Promise<void> {
    const live = await this.attach(sessionId);
    const result = await this.call<acp.SetSessionConfigOptionResponse>(
      acp.methods.agent.session.setConfigOption,
      { sessionId, configId, value },
    );
    live.state.config = configOptions(result.configOptions);
    this.changed(live);
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const live = await this.attach(sessionId);
    await this.call(acp.methods.agent.session.setMode, { sessionId, modeId });
    live.state.modes = { ...live.state.modes, current: modeId };
    this.changed(live);
  }

  /* -------------------------------------------------------------- talking -- */

  private blocks(live: Live, body: PromptBody): acp.ContentBlock[] {
    const blocks: acp.ContentBlock[] = [];
    if (body.text) blocks.push({ type: 'text', text: body.text });
    for (const mention of body.mentions ?? []) {
      const file = path.resolve(live.cwd, mention);
      blocks.push({ type: 'resource_link', name: mention, uri: pathToFileURL(file).href });
    }
    for (const attachment of body.attachments ?? []) {
      if (PROMPT_IMAGES.has(attachment.mimeType)) {
        blocks.push({ type: 'image', mimeType: attachment.mimeType, data: attachment.data });
        continue;
      }
      // Other files are kept beside the web data and named to the agent.
      const dir = path.join(this.options.uploadsDir, live.id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const safe = path.basename(attachment.name).replaceAll(/[^\w.()-]+/gu, '_') || 'file';
      const file = path.join(dir, `${randomUUID().slice(0, 8)}-${safe}`);
      writeFileSync(file, Buffer.from(attachment.data, 'base64'), { mode: 0o600 });
      blocks.push({ type: 'resource_link', name: attachment.name, uri: pathToFileURL(file).href });
    }
    return blocks;
  }

  async prompt(sessionId: string, body: PromptBody): Promise<'sent' | 'steered' | 'queued'> {
    if (!body.text.trim() && !body.attachments?.length) throw new Conflict('Write a message first.');
    const live = await this.attach(sessionId);
    if (live.state.running) {
      if (body.mode !== 'steer' && body.mode !== 'queue') {
        throw new Conflict('The session is busy. Steer it or queue the message.');
      }
      if (body.attachments?.length) {
        throw new Conflict('Attachments cannot join a running turn. Send them when it is over.');
      }
      if (body.mode === 'steer') {
        try {
          await this.call('alran/session/steer', { sessionId, text: body.text });
          this.emit(live, [live.transcript.user(body.text)]);
          return 'steered';
        } catch (error) {
          // The turn was ending while the message was on its way: it goes next.
          if (!turnWasOver(error)) throw error;
          if (!live.state.running) {
            this.run(live, body);
            return 'sent';
          }
        }
      }
      live.state.queue = [...live.state.queue, { id: randomUUID(), text: body.text }];
      this.changed(live);
      return 'queued';
    }
    if (this.listed.get(sessionId)?.status === 'started' && !live.state.steerable) {
      throw new Conflict('This session is working in another window. Wait until it has finished.');
    }
    this.run(live, body);
    return 'sent';
  }

  /** Sends a prompt and returns at once: what happens arrives as session updates. */
  private run(live: Live, body: PromptBody): void {
    const blocks = this.blocks(live, body);
    const images = blocks.flatMap((block) =>
      block.type === 'image' ? [{ mimeType: block.mimeType, data: block.data }] : [],
    );
    const names = blocks.flatMap((block) => (block.type === 'resource_link' ? [block.name] : []));
    const shown = [body.text, ...names.map((name) => `📎 ${name}`)].filter(Boolean).join('\n');
    this.emit(live, [live.transcript.user(shown, images as TextEntry['images'])]);
    live.state.running = true;
    live.state.steerable = true;
    live.ownTurn = true;
    delete live.state.stopReason;
    delete live.state.tokensPerSecond;
    this.changed(live);
    const listed = this.listed.get(live.id);
    if (listed) {
      listed.status = 'started';
      listed.updatedAt = Date.now();
      listed.title ??= body.text.slice(0, 80);
    }
    this.publishListIfChanged();
    void this.call<acp.PromptResponse>(acp.methods.agent.session.prompt, {
      sessionId: live.id,
      prompt: blocks,
    }).then(
      (response) => this.settle(live, response.stopReason, undefined),
      (error: unknown) => this.settle(live, 'error', errorText(error)),
    );
  }

  private settle(live: Live, stopReason: string, error: string | undefined): void {
    if (this.live.get(live.id) !== live) return;
    if (live.state.tokensPerSecond !== undefined) this.recordRate(live, live.state.tokensPerSecond);
    live.state.running = false;
    live.state.steerable = false;
    live.state.stopReason = stopReason;
    const listed = this.listed.get(live.id);
    if (listed) listed.status = error ? 'error' : 'finished';
    if (error) this.emit(live, [live.transcript.notice(error, 'error')]);
    else if (stopReason === 'cancelled') this.emit(live, [live.transcript.notice('Stopped')]);
    this.changed(live);
    this.publishListIfChanged();
    const next = live.state.queue[0];
    if (next && stopReason !== 'cancelled' && !error) {
      live.state.queue = live.state.queue.slice(1);
      this.run(live, { text: next.text });
      return;
    }
    this.options.notify(
      listed ? this.titleOf(listed) : 'A session',
      error ? 'Failed' : stopReason === 'cancelled' ? 'Stopped' : 'Finished',
      live.id,
    );
    // Remember where the listing stands now, so our own turn is not read again.
    void this.readList()
      .then(() => {
        live.seen = this.listed.get(live.id)?.updatedAt ?? live.seen;
      })
      .catch(() => undefined)
      .finally(() => (live.ownTurn = live.state.running));
  }

  private recordRate(live: Live, rate: number): void {
    const option = live.state.config.find((config) => config.id === 'model');
    const model = option?.value.split(':')[2];
    if (!model) return;
    const key = `${new Date().toISOString().slice(0, 10)} ${decodeURIComponent(model)}`;
    this.options.meta.change((meta) => {
      const entry = (meta.rates[key] ??= { sum: 0, count: 0 });
      entry.sum += rate;
      entry.count += 1;
    });
  }

  unqueue(sessionId: string, itemId: string): void {
    const live = this.live.get(sessionId);
    if (!live) return;
    live.state.queue = live.state.queue.filter((item) => item.id !== itemId);
    this.changed(live);
  }

  async cancel(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live?.state.steerable) throw new Conflict('Nothing that was started here is running.');
    live.state.queue = [];
    await this.agent.notify(acp.methods.agent.session.cancel, { sessionId });
    for (const map of [this.permissions, this.questions] as const) {
      for (const waiting of [...map.values()]) {
        if (waiting.sessionId !== sessionId) continue;
        (waiting.answer as (value: unknown) => void)(
          map === this.permissions ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' },
        );
      }
    }
  }

  async remove(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (live?.state.running) throw new Conflict('Stop the session before deleting it.');
    await this.call(acp.methods.agent.session.delete, { sessionId });
    this.live.delete(sessionId);
    this.listed.delete(sessionId);
    this.options.meta.mark(sessionId, { title: '', pinned: false, archived: false });
    this.publishListIfChanged();
  }

  mark(sessionId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }): void {
    this.options.meta.mark(sessionId, patch);
    this.publishListIfChanged();
  }

  async fork(sessionId: string, messageId?: string): Promise<string> {
    const entry = await this.entry(sessionId);
    const forked = await this.call<acp.ForkSessionResponse>(acp.methods.agent.session.fork, {
      sessionId,
      cwd: entry.cwd,
      mcpServers: [],
      ...(messageId ? { _meta: { 'alran-code/forkMessageId': messageId } } : {}),
    });
    await this.refresh();
    this.publishListIfChanged();
    return forked.sessionId;
  }

  async stopAgents(sessionId: string): Promise<void> {
    await this.attach(sessionId);
    await this.call('alran/session/delegation/stop', { sessionId });
  }

  /* -------------------------------------------------------------- catalog -- */

  async catalog(cwd?: string): Promise<Catalog> {
    const raw = await this.call<{
      models: {
        providerId: string;
        modelId: string;
        variant?: string;
        displayName?: string;
        supportedVariants?: string[];
        effortOptions?: string[];
        selected?: boolean;
      }[];
      permissionMode: string | null;
      planModeAvailable: boolean;
      skills: Catalog['skills'];
      mcpServers: Catalog['mcpServers'];
    }>('alran/catalog/get', cwd ? { cwd } : {});
    const models = raw.models.flatMap((model) => {
      const variants = model.supportedVariants?.length
        ? model.supportedVariants
        : [model.variant];
      return variants.map((variant) => ({
        value: modelValue(model.providerId, model.modelId, variant),
        name: `${model.displayName ?? model.modelId}${variant ? ` · ${variant}` : ''}`,
        providerId: model.providerId,
        modelId: model.modelId,
        ...(variant ? { variant } : {}),
        selected: Boolean(model.selected) && (model.variant === undefined || model.variant === variant),
        efforts: model.effortOptions ?? [],
      }));
    });
    return { ...raw, models };
  }

  async selectModel(model: { providerId: string; modelId: string; variant?: string }): Promise<void> {
    await this.call('alran/catalog/select_model', model);
  }

  async setPermissionMode(mode: string): Promise<void> {
    await this.call('alran/catalog/set_permission_mode', { mode });
  }

  search(query: string, signal?: AbortSignal): Promise<unknown> {
    return this.call('alran/session/search', { query, limit: 30 }, signal);
  }

  usageOf(sessionId: string): Promise<{
    rows: Array<{
      model?: string;
      ts?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      costUsd?: number;
    }>;
    context: { used: number; size: number } | null;
  }> {
    return this.call('alran/session/usage', { sessionId });
  }

  stop(): void {
    this.agent.stop();
  }
}

export function modelValue(providerId: string, modelId: string, variant?: string): string {
  const base = ['m', encodeURIComponent(providerId), encodeURIComponent(modelId)];
  return (variant === undefined ? [...base, 'u'] : [...base, 'v', encodeURIComponent(variant)]).join(':');
}

function errorText(error: unknown): string {
  const data = (error as { data?: unknown }).data;
  const message = error instanceof Error ? error.message : String(error);
  return typeof data === 'string' ? `${message}: ${data}` : message;
}

function configOptions(options: readonly acp.SessionConfigOption[]): ConfigOption[] {
  return options.flatMap((option): ConfigOption[] => {
    if (option.type !== 'select') return [];
    return [
      {
        id: option.id,
        name: option.name,
        value: option.currentValue,
        options: option.options.flatMap((entry) =>
          'options' in entry
            ? entry.options.map(({ value, name }) => ({ value, name }))
            : [{ value: entry.value, name: entry.name }],
        ),
      },
    ];
  });
}

export function questionFields(schema: acp.ElicitationSchema | undefined): QuestionField[] {
  const required = new Set(schema?.required ?? []);
  return Object.entries(schema?.properties ?? {}).map(([id, raw]): QuestionField => {
    const property = raw as {
      type?: string;
      title?: string;
      description?: string;
      oneOf?: { const: string; title: string; description?: string }[];
      enum?: string[];
      items?: { anyOf?: { const: string; title: string; description?: string }[]; enum?: string[] };
    };
    const choices =
      property.oneOf ??
      property.items?.anyOf ??
      (property.enum ?? property.items?.enum)?.map((value) => ({
        const: value,
        title: value,
        description: undefined,
      })) ??
      [];
    return {
      id,
      title: property.title ?? id,
      ...(property.description ? { description: property.description } : {}),
      type: property.type === 'array' ? 'multi' : choices.length ? 'choice' : 'text',
      options: choices.map((choice) => ({
        value: choice.const,
        label: choice.title,
        ...(choice.description ? { description: choice.description } : {}),
      })),
      required: required.has(id),
    };
  });
}
