/**
 * S1 transports (Design §5.5).
 *
 * The wire reference is the Perplexity Decisions API:
 *   POST {endpoint}/v1/decisions
 *   Authorization: Bearer <key>
 *   { "model": "pplx-decider-v1.3", "state": "...", "questions": { … } }
 *   → { "model", "answers": { name: { type, … } }, "usage": {…} }
 *
 * Transports:
 *  - `PerplexityDeciderTransport`: hosted `api.perplexity.ai` (default).
 *  - `CustomDeciderTransport`: self-hosted or gateway-routed endpoint
 *    speaking the same wire (data sovereignty; R17).
 *  - `MockDeciderTransport`: deterministic answers from a lookup table for
 *    tests and offline bench runs.
 *  - `UnavailableDeciderTransport`: no key/model → every call throws a
 *    config error → "no verdict" → fail-closed (AUTO-41).
 *
 * Rate limit is 10 req/s per org (hosted); the engine serializes S1 calls
 * per process via the `s1` single-flight queue (see reviewer.ts).
 */

import type { DeciderRequest, DeciderResponse, S1Transport } from '../types.js';
import { DeciderTransportError } from '../types.js';

export interface PerplexityTransportOptions {
  model: string;
  endpoint?: string;
  apiKey?: string;
  /** Env var to read the key from when `apiKey` is not given. */
  apiKeyEnv?: string;
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

const DEFAULT_ENDPOINT = 'https://api.perplexity.ai';

export function resolveApiKey(opts: { apiKey?: string; apiKeyEnv?: string }): string | undefined {
  if (opts.apiKey) return opts.apiKey;
  const env = opts.apiKeyEnv ?? 'PERPLEXITY_API_KEY';
  const v = process.env[env];
  return v && v.length > 0 ? v : undefined;
}

function baseTransport(opts: { model: string; endpoint?: string; timeoutMs?: number; fetchImpl?: typeof fetch }): {
  endpoint: string;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  model: string;
} {
  return {
    endpoint: (opts.endpoint ?? DEFAULT_ENDPOINT).replace(/\/$/, ''),
    timeoutMs: opts.timeoutMs ?? 4000,
    fetchImpl: opts.fetchImpl ?? fetch,
    model: opts.model,
  };
}

async function postDecisions(
  t: ReturnType<typeof baseTransport>,
  apiKey: string,
  req: DeciderRequest,
): Promise<DeciderResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), t.timeoutMs);
  let res: Response;
  try {
    res = await t.fetchImpl(`${t.endpoint}/v1/decisions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(req),
      signal: controller.signal,
    });
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    throw new DeciderTransportError(aborted ? 'timeout' : 'network', `decider request failed: ${String(err)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new DeciderTransportError('http', `decider HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = (await res.json()) as DeciderResponse;
  return json;
}

export class PerplexityDeciderTransport implements S1Transport {
  readonly id = 'perplexity';
  readonly model: string;
  private readonly t: ReturnType<typeof baseTransport>;
  private readonly key: string | undefined;

  constructor(opts: PerplexityTransportOptions) {
    this.t = baseTransport(opts);
    this.model = opts.model;
    this.key = resolveApiKey(opts);
  }

  get available(): boolean {
    return this.key !== undefined;
  }

  async decide(req: DeciderRequest): Promise<DeciderResponse> {
    if (!this.key) {
      throw new DeciderTransportError('config', 'no API key configured for the Perplexity Decider transport');
    }
    return postDecisions(this.t, this.key, req);
  }
}

export class CustomDeciderTransport implements S1Transport {
  readonly id = 'custom';
  readonly model: string;
  private readonly t: ReturnType<typeof baseTransport>;
  private readonly key: string | undefined;

  constructor(opts: PerplexityTransportOptions) {
    this.t = baseTransport(opts);
    this.model = opts.model;
    this.key = resolveApiKey(opts);
  }

  get available(): boolean {
    // Self-hosted endpoints usually have no key; absence is fine.
    return true;
  }

  async decide(req: DeciderRequest): Promise<DeciderResponse> {
    return postDecisions(this.t, this.key ?? 'none', req);
  }
}

/**
 * Deterministic transport for tests/bench: answers from a lookup keyed by
 * the digest of the request state+questions, or a constant function.
 */
export class MockDeciderTransport implements S1Transport {
  readonly id = 'mock';
  readonly model: string;
  private readonly responder: (req: DeciderRequest) => DeciderResponse;

  constructor(model: string, responder: (req: DeciderRequest) => DeciderResponse) {
    this.model = model;
    this.responder = responder;
  }

  get available(): boolean {
    return true;
  }

  async decide(req: DeciderRequest): Promise<DeciderResponse> {
    return this.responder(req);
  }
}

/** No model available: every review is "no verdict" (fail-closed). */
export class UnavailableDeciderTransport implements S1Transport {
  readonly id = 'unavailable';
  readonly model: string;

  constructor(model: string) {
    this.model = model;
  }

  get available(): boolean {
    return false;
  }

  async decide(_req: DeciderRequest): Promise<DeciderResponse> {
    throw new DeciderTransportError('config', 'no S1 model configured');
  }
}
