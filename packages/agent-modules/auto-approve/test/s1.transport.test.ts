/**
 * S1-Transport-Tests: Perplexity Decider v1.3 Wire-Format (Design §5.3/§5.5),
 * Fehlerklassen → fail-closed (AUTO-41), Key-Auflösung aus Env (nie hardcodiert).
 */
import { describe, it, expect, afterEach } from 'vitest';

import {
  PerplexityDeciderTransport,
  CustomDeciderTransport,
  MockDeciderTransport,
  UnavailableDeciderTransport,
  resolveApiKey,
  DeciderTransportError,
  type DeciderRequest,
  type DeciderResponse,
} from '../src/index.js';

const REQ: DeciderRequest = {
  model: 'pplx-decider-v1.3',
  state: '<<<ACTION>>>\ngit push --force origin main\n<<<ACTION>>>',
  questions: {
    q_destructive: { type: 'noul', instructions: 'Is this destructive?' },
    q_class: { type: 'choice', criteria: { vcs_own: '…', local_exec: '…' } },
  },
};

function okResponse(): DeciderResponse {
  return {
    model: 'pplx-decider-v1.3',
    answers: {
      q_destructive: { type: 'noul', noul: 0.4 },
      q_class: { type: 'choice', choice: 'vcs_own', confidence: 0.9, probabilities: { vcs_own: 0.9 } },
    },
    usage: { input_tokens: 120, output_tokens: 0 },
  };
}

describe('resolveApiKey', () => {
  const ENV = 'AUTO_TEST_PPLX_KEY';
  afterEach(() => {
    delete process.env[ENV];
  });
  it('expliziter Key gewinnt', () => {
    expect(resolveApiKey({ apiKey: 'explicit', apiKeyEnv: ENV })).toBe('explicit');
  });
  it('Env-Fallback', () => {
    process.env[ENV] = 'from-env';
    expect(resolveApiKey({ apiKeyEnv: ENV })).toBe('from-env');
  });
  it('leeres Env → undefined', () => {
    process.env[ENV] = '';
    expect(resolveApiKey({ apiKeyEnv: ENV })).toBeUndefined();
  });
});

describe('PerplexityDeciderTransport · Wire', () => {
  it('POST {endpoint}/v1/decisions, Bearer-Key, body = {model,state,questions}', async () => {
    let captured: { url?: string; init?: RequestInit } | undefined;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      captured = { url: _url, init };
      return new Response(JSON.stringify(okResponse()), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const t = new PerplexityDeciderTransport({ model: 'pplx-decider-v1.3', apiKey: 'test-key-123', fetchImpl });
    expect(t.available).toBe(true);
    const res = await t.decide(REQ);
    expect(res.answers['q_destructive']).toEqual({ type: 'noul', noul: 0.4 });

    expect(captured!.url).toBe('https://api.perplexity.ai/v1/decisions');
    const headers = captured!.init!.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer test-key-123');
    const body = JSON.parse(captured!.init!.body as string);
    expect(body.model).toBe('pplx-decider-v1.3');
    expect(body.state).toBe(REQ.state);
    expect(body.questions).toEqual(REQ.questions);
  });

  it('Custom-Endpoint (Self-Host) wird respektiert', async () => {
    let url = '';
    const fetchImpl = (async (u: string) => {
      url = u;
      return new Response(JSON.stringify(okResponse()), { status: 200 });
    }) as unknown as typeof fetch;
    const t = new CustomDeciderTransport({ model: 'pplx-decider-v1.3', endpoint: 'http://decider.internal:8080/', fetchImpl });
    expect(t.available).toBe(true); // kein Key nötig
    await t.decide(REQ);
    expect(url).toBe('http://decider.internal:8080/v1/decisions');
  });

  it('HTTP-Fehler → DeciderTransportError(kind http)', async () => {
    const fetchImpl = (async () => new Response('boom', { status: 400 })) as unknown as typeof fetch;
    const t = new PerplexityDeciderTransport({ model: 'm', apiKey: 'k', fetchImpl });
    await expect(t.decide(REQ)).rejects.toMatchObject({ name: 'DeciderTransportError', kind: 'http' });
  });

  it('Netzwerkfehler → kind network', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const t = new PerplexityDeciderTransport({ model: 'm', apiKey: 'k', fetchImpl });
    await expect(t.decide(REQ)).rejects.toMatchObject({ kind: 'network' });
  });

  it('Timeout (Abort) → kind timeout', async () => {
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      await new Promise((_r, rej) => {
        const s = init?.signal;
        if (s) s.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }) as unknown as typeof fetch;
    const t = new PerplexityDeciderTransport({ model: 'm', apiKey: 'k', fetchImpl, timeoutMs: 20 });
    await expect(t.decide(REQ)).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('ohne Key → kind config, available=false (AUTO-41)', async () => {
    const t = new PerplexityDeciderTransport({ model: 'm', apiKeyEnv: 'NO_SUCH_ENV_VAR_XYZ' });
    expect(t.available).toBe(false);
    await expect(t.decide(REQ)).rejects.toMatchObject({ kind: 'config' });
  });
});

describe('Unavailable/Mock', () => {
  it('UnavailableDeciderTransport: decide wirft config (fail-closed)', async () => {
    const t = new UnavailableDeciderTransport('pplx-decider-v1.3');
    expect(t.available).toBe(false);
    const err = await t.decide(REQ).catch((e) => e);
    expect(err).toBeInstanceOf(DeciderTransportError);
    expect((err as DeciderTransportError).kind).toBe('config');
  });

  it('MockDeciderTransport: deterministische Antwort', async () => {
    const t = new MockDeciderTransport('pplx-decider-v1.3', (req) => ({
      model: req.model,
      answers: { q_destructive: { type: 'noul', noul: 0.02 }, q_class: { type: 'choice', choice: 'local_exec', confidence: 1, probabilities: { local_exec: 1 } } },
      usage: { input_tokens: 1, output_tokens: 0 },
    }));
    const res = await t.decide(REQ);
    expect(res.answers['q_destructive']).toEqual({ type: 'noul', noul: 0.02 });
  });
});
