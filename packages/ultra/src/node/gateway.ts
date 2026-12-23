/**
 * The only way from an agent to a model.
 *
 * The agent talks to this server instead of the provider. The key never enters
 * the agent's world, the model cannot be swapped for a dearer one, usage is
 * counted where it happens, and the cap of the action holds even if the agent
 * loops. Short rate limits are waited out here, so that they do not cost the
 * agent the work it has already done.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NO_USAGE, type Usage } from '../engine/index.js';
import { pause } from './processes.js';

export interface Price {
  /** USD per million tokens. */
  readonly input: number;
  readonly output: number;
}

export interface Upstream {
  /** Base URL of an endpoint that speaks the OpenAI chat completions format. */
  readonly baseURL: string;
  readonly apiKey?: string;
  readonly model: string;
  /** Used when the endpoint does not report what a call cost. Free is a price too: 0 and 0. */
  readonly price?: Price;
}

/**
 * Counted when neither the endpoint nor the user says what a call costs. It is
 * high on purpose: a budget that ends a run too early is a nuisance, a budget
 * that counts unknown costs as nothing is no budget.
 */
export const ASSUMED_PRICE: Price = { input: 5, output: 25 };

export interface Trouble {
  readonly status: 'throttled' | 'outage' | 'unusable';
  readonly error: string;
  readonly retryAt?: number;
}

export interface GatewayOptions {
  readonly upstream: Upstream;
  readonly cap?: Usage;
  /** How long the agent has. It is told to finish before this runs out. */
  readonly timeMs?: number;
  /** Tools the agent may see. Others are taken out of every request. */
  readonly tools?: readonly string[];
  /** How long one request may wait for a rate limit or an outage to pass. */
  readonly patienceMs?: number;
  /** Silence after which an answer counts as broken off. */
  readonly idleMs?: number;
}

const FIRST_WAIT_MS = 2_000;
const LONGEST_WAIT_MS = 30_000;
const MAX_BODY = 64 * 1024 * 1024;

export class Gateway {
  private readonly server: Server;
  private spent: Usage = NO_USAGE;
  /** What the latest request used: the next one will hardly be smaller. */
  private latest: Usage = NO_USAGE;
  /** What the last request ran into; a success clears it. */
  trouble: Trouble | undefined;
  /** True when the cap stopped the agent. */
  capped = false;
  /** When the first request came; the agent's time counts from there. */
  private began: number | undefined;
  private requested = 0;
  private took = 0;

  constructor(private readonly options: GatewayOptions) {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        fail(response, 502, error instanceof Error ? error.message : String(error));
      });
    });
  }

  get usage(): Usage {
    return this.spent;
  }

  /** Listens on a unix socket, or on a free loopback port when no path is given. */
  async listen(socket?: string): Promise<{ readonly port?: number }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      if (socket) this.server.listen(socket, resolve);
      else this.server.listen(0, '127.0.0.1', resolve);
    });
    return socket ? {} : { port: (this.server.address() as AddressInfo).port };
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions')) {
      return fail(response, 404, 'only chat completions are available here');
    }
    const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
    const { cap, upstream } = this.options;
    if (cap && (this.spent.tokens >= cap.tokens || this.spent.requests >= cap.requests || overspent(this.spent, cap))) {
      this.capped = true;
      return fail(response, 403, 'the budget of this agent is used up');
    }
    body.model = upstream.model;
    if (body.stream === true) body.stream_options = { include_usage: true };
    if (this.options.tools && Array.isArray(body.tools)) {
      body.tools = body.tools.filter((tool) => this.options.tools!.includes(toolName(tool)));
      if (!this.options.tools.includes('skill')) withoutSkills(body.messages);
    }
    const now = Date.now();
    this.began ??= now;
    if (this.requested > 0) this.took = now - this.requested;
    this.requested = now;
    const { timeMs } = this.options;
    const time = timeMs ? { used: now - this.began, all: timeMs, step: this.took } : undefined;
    if (Array.isArray(body.messages)) land(body, cap, this.spent, this.latest, time);
    const payload = JSON.stringify(body);

    const gone = new AbortController();
    response.once('close', () => gone.abort());
    const patience = Date.now() + (this.options.patienceMs ?? 90_000);
    for (let wait = FIRST_WAIT_MS; ; wait = Math.min(wait * 2, LONGEST_WAIT_MS)) {
      const attempt = await this.forward(payload, response, gone.signal);
      if (attempt === 'done' || gone.signal.aborted) return;
      this.trouble = attempt.trouble;
      const { status, retryAt } = attempt.trouble;
      const until = Math.max(retryAt ?? 0, Date.now() + wait);
      if (status === 'unusable' || until > patience) {
        return fail(response, attempt.code, attempt.trouble.error);
      }
      await pause(until - Date.now());
      if (gone.signal.aborted) return;
    }
  }

  private async forward(
    payload: string,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<'done' | { readonly code: number; readonly trouble: Trouble }> {
    const { upstream } = this.options;
    const idle = new AbortController();
    let timer = setTimeout(() => idle.abort(), this.options.idleMs ?? 300_000);
    const alive = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), this.options.idleMs ?? 300_000);
    };
    const meter = new Meter(payload.length, upstream);
    let started = false;
    try {
      const answer = await fetch(`${upstream.baseURL.replace(/\/+$/u, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(upstream.apiKey ? { authorization: `Bearer ${upstream.apiKey}` } : {}),
        },
        body: payload,
        signal: AbortSignal.any([signal, idle.signal]),
      });
      if (!answer.ok) {
        return { code: answer.status, trouble: diagnose(answer.status, await answer.text(), answer.headers) };
      }
      const decoder = new TextDecoder();
      for await (const chunk of answer.body ?? []) {
        alive();
        const text = decoder.decode(chunk as Uint8Array, { stream: true });
        if (!started) {
          // Some endpoints answer 200 and put the error into the body.
          const hidden = errorInside(text);
          if (hidden) return { code: hidden.code, trouble: diagnose(hidden.code, hidden.message, answer.headers) };
          started = true;
          response.writeHead(200, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
        }
        meter.add(text);
        response.write(chunk);
      }
      if (!started) return { code: 502, trouble: { status: 'outage', error: 'the endpoint sent an empty answer' } };
      // An endpoint can also break off politely, inside a well-formed stream.
      const broken = meter.broken();
      this.trouble = broken ? { status: 'outage', error: broken } : undefined;
      response.end();
      return 'done';
    } catch (error) {
      if (signal.aborted) return 'done';
      const reason = idle.signal.aborted ? 'the endpoint went silent' : describe(error);
      const trouble: Trouble = { status: 'outage', error: reason };
      if (!started) return { code: 502, trouble };
      // The agent has seen half an answer; only its own client can start over.
      this.trouble = trouble;
      response.destroy();
      return 'done';
    } finally {
      clearTimeout(timer);
      if (started) {
        this.latest = meter.usage();
        this.spent = add(this.spent, this.latest);
      }
    }
  }
}

/** Reads usage out of an answer while it passes by. */
class Meter {
  private rest = '';
  private received = 0;
  private reported: { tokens: number; usd: number } | undefined;
  private trouble: string | undefined;

  constructor(
    private readonly sent: number,
    private readonly upstream: Upstream,
  ) {}

  add(text: string): void {
    this.received += text.length;
    this.rest += text;
    const lines = this.rest.split('\n');
    this.rest = lines.pop() ?? '';
    for (const line of lines) this.read(line);
  }

  /** Why the endpoint gave up in the middle of its answer, if it did. */
  broken(): string | undefined {
    if (this.rest) this.read(this.rest);
    return this.trouble;
  }

  private read(line: string): void {
    if (!line.includes('"usage"') && !line.includes('"error"')) return;
    const chunk = parse(line.replace(/^data:\s*/u, '')) as
      | { usage?: Record<string, unknown>; error?: { message?: unknown }; choices?: { finish_reason?: unknown }[] }
      | undefined;
    if (chunk?.error || chunk?.choices?.[0]?.finish_reason === 'error') {
      this.trouble = `the endpoint broke off its answer: ${String(chunk.error?.message ?? 'no reason given').slice(0, 300)}`;
    }
    const usage = chunk?.usage;
    if (!usage) return;
    const input = Number(usage.prompt_tokens) || 0;
    const output = Number(usage.completion_tokens) || 0;
    this.reported = {
      tokens: input + output,
      usd: typeof usage.cost === 'number' ? usage.cost : this.price(input, output),
    };
  }

  private price(input: number, output: number): number {
    const { price = ASSUMED_PRICE } = this.upstream;
    return (input * price.input + output * price.output) / 1e6;
  }

  usage(): Usage {
    if (this.rest) this.read(this.rest);
    if (this.reported) return { usd: this.reported.usd, tokens: this.reported.tokens, requests: 1 };
    // Four characters per token is the usual rule of thumb. The stream's own
    // framing makes this too high, which is the safe side for a limit.
    const input = Math.ceil(this.sent / 4);
    const output = Math.ceil(this.received / 4);
    return { usd: this.price(input, output), tokens: input + output, requests: 1 };
  }
}

const LANDING = 0.75;
/** Of its time an agent may work this much before it is told to wrap up, and this much before it has to answer. */
const HURRY = 0.65;
const LAST = 0.85;

/**
 * An agent that is cut off in the middle has cost everything and says nothing.
 * So it is told in time that its room ends, and its last request can only be an answer.
 */
function land(
  body: Record<string, unknown>,
  cap: Usage | undefined,
  spent: Usage,
  latest: Usage,
  time?: { readonly used: number; readonly all: number; readonly step: number },
): void {
  const kinds = cap ? (['usd', 'tokens', 'requests'] as const).filter((kind) => cap[kind] > 0) : [];
  // A slow model needs room for one more step and for the answer itself.
  const late = !!time && spent.requests > 0 && (time.used >= LAST * time.all || time.used + 2 * time.step >= time.all);
  const last = late || (spent.requests > 0 && kinds.some((kind) => spent[kind] + 2 * latest[kind] > cap![kind]));
  const near = kinds.some((kind) => spent[kind] >= LANDING * cap![kind]) || (!!time && time.used >= HURRY * time.all);
  if (!last && !near) return;
  const text = last
    ? 'Your room for this task is used up. This is your last message and you cannot use tools any more. Give your final answer now, in the form your task asks for, from what you know. Say honestly what is unfinished or unchecked.'
    : 'Your room for this task is nearly used up. Start nothing new. Bring what you have into a usable state with as few steps as possible, then give your final answer in the form your task asks for.';
  body.messages = [...(body.messages as unknown[]), { role: 'user', content: text }];
  if (last && Array.isArray(body.tools) && body.tools.length > 0) body.tool_choice = 'none';
}

function overspent(spent: Usage, cap: Usage): boolean {
  return cap.usd > 0 && spent.usd >= cap.usd;
}

function add(a: Usage, b: Usage): Usage {
  return { usd: a.usd + b.usd, tokens: a.tokens + b.tokens, requests: a.requests + b.requests };
}

/** Sorts an error into what waiting can fix and what it cannot. */
export function diagnose(code: number, body: string, headers: Headers, now = Date.now()): Trouble {
  const parsed = parse(body) as { error?: { message?: unknown } | string } | undefined;
  const message = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.message;
  const error = `${String(code)}: ${(typeof message === 'string' ? message : body).trim().slice(0, 300) || 'no reason given'}`;
  if (code === 429) {
    const retryAt = retryTime(headers, now);
    return { status: 'throttled', error, ...(retryAt ? { retryAt } : {}) };
  }
  if (code === 408 || code === 409 || code >= 500) return { status: 'outage', error };
  return { status: 'unusable', error };
}

/** When a rate limit ends, from the headers that endpoints use for it. */
function retryTime(headers: Headers, now: number): number | undefined {
  const after = headers.get('retry-after');
  if (after) {
    const seconds = Number(after);
    const at = Number.isFinite(seconds) ? now + seconds * 1_000 : Date.parse(after);
    if (Number.isFinite(at)) return at;
  }
  const reset = Number(headers.get('x-ratelimit-reset'));
  if (!Number.isFinite(reset) || reset <= 0) return undefined;
  // Seen in the wild: milliseconds since 1970, seconds since 1970, seconds from now.
  const at = reset > 1e12 ? reset : reset > 1e9 ? reset * 1_000 : now + reset * 1_000;
  return at > now ? at : undefined;
}

function errorInside(text: string): { code: number; message: string } | undefined {
  const line = text.split('\n').find((entry) => entry.trim() !== '' && !entry.startsWith(':')) ?? '';
  const error = (parse(line.replace(/^data:\s*/u, '')) as { error?: unknown } | undefined)?.error;
  if (!error || typeof error !== 'object') return undefined;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return { code: Number(code) >= 400 ? Number(code) : 502, message: String(message ?? 'unknown error') };
}

/** The list of skills is long, and useless to an agent that cannot load one. */
function withoutSkills(messages: unknown): void {
  const system = (Array.isArray(messages) ? messages : []).find(
    (message: { role?: unknown }) => message.role === 'system',
  ) as { content?: unknown } | undefined;
  if (typeof system?.content === 'string') {
    system.content = system.content.replace(/<available_skills>[\s\S]*?<\/available_skills>/gu, '');
  }
}

function toolName(tool: unknown): string {
  return String((tool as { function?: { name?: unknown } } | null)?.function?.name);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

function fail(response: ServerResponse, code: number, message: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(code, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: { message, code } }));
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('the request is too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
