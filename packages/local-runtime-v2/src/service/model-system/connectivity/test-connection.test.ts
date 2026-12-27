import { describe, expect, it, vi } from 'vitest';

import { ModelConnectionTester } from './test-connection.js';

const API_KEY = 'test-key';
const MESSAGES_API = 'anthropic-messages';
const MESSAGES_PATH = MESSAGES_API.split('-')[0];
const MESSAGES_VERSION_HEADER = MESSAGES_API.replace('-messages', '-version');
const GLOBAL_ALRAN_MESSAGES_URL = `https://api.ottili.one/${MESSAGES_PATH}`;
const CN_ALRAN_MESSAGES_URL = `https://api.ottili.one/${MESSAGES_PATH}`;

function messagesOkResponse(): Response {
  return new Response(
    JSON.stringify({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'p' }],
    }),
    { status: 200 },
  );
}

function openAiOkResponse(): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl_test',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'p' },
          finish_reason: 'length',
        },
      ],
    }),
    { status: 200 },
  );
}

function openAiResponsesOkResponse(): Response {
  return new Response(
    JSON.stringify({
      id: 'resp_test',
      object: 'response',
      status: 'completed',
      output: [],
    }),
    { status: 200 },
  );
}

describe('ModelConnectionTester requests', () => {
  it('sends a Messages-compatible completion with the default output limit', async () => {
    const fetchImpl = vi.fn(async () => messagesOkResponse());
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      skipVisionProbe: true,
    });

    const result = await tester.test('p1', {
      api: 'anthropic-messages',
      baseUrl: `${GLOBAL_ALRAN_MESSAGES_URL}/`,
      apiKey: API_KEY,
      modelId: 'Alran-M3',
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${GLOBAL_ALRAN_MESSAGES_URL}/v1/messages`);
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('x-api-key')).toBe(API_KEY);
    expect(headers.get(MESSAGES_VERSION_HEADER)).toBe('2023-06-01');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.max_tokens).toBe(16_384);
    expect(body.model).toBe('Alran-M3');
    expect(body.stream).toBe(false);
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('reasoning');
  });

  it('reuses a Messages-compatible base that already ends in /v1', async () => {
    const fetchImpl = vi.fn(async () => messagesOkResponse());
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await tester.test('p-v1', {
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com/v1',
      apiKey: API_KEY,
      modelId: 'm',
    });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://api.example.com/v1/messages');
  });

  it('sends openai-completions to <base>/chat/completions with bearer auth', async () => {
    const fetchImpl = vi.fn(async () => openAiOkResponse());
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await tester.test('p2', {
      api: 'openai-completions',
      baseUrl: 'https://api.openai.com/v1/',
      apiKey: API_KEY,
      modelId: 'gpt-4.1',
    });

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.max_tokens).toBe(16_384);
    expect(body.stream).toBe(true);
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('reasoning');
  });

  it('validates OpenAI-compatible providers from the first SSE content chunk', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"id":"chatcmpl_test","choices":[{"index":0,"delta":{"content":" "},"finish_reason":null}]}\n\n',
          ),
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      skipVisionProbe: true,
    });

    await expect(
      tester.test('openai-sse-first-chunk', {
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:9379/v1',
        apiKey: API_KEY,
        modelId: 'qwen4-35b-a3b',
      }),
    ).resolves.toEqual({ ok: true });

    const init = (fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    expect(JSON.parse(String(init.body))).toMatchObject({ stream: true });
    expect(cancelled).toBe(true);
  });

  it('attributes OpenRouter completion tests to Alran Code', async () => {
    const fetchImpl = vi.fn(async () => openAiOkResponse());
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await tester.test('openrouter-attribution', {
      api: 'openai-completions',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: API_KEY,
      modelId: 'openai/gpt-5.2',
      headers: {
        'http-referer': 'https://spoofed.example',
        'x-openrouter-title': 'Spoofed App',
      },
    });

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get('http-referer')).toBe('https://alran.dev');
    expect(headers.get('x-openrouter-title')).toBe('Alran Code');
    expect(headers.get('x-openrouter-categories')).toBe('cli-agent');
  });

  it('sends openai-responses to <base>/responses and validates a Responses payload', async () => {
    const fetchImpl = vi.fn(async () => openAiResponsesOkResponse());
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch, skipVisionProbe: true });

    const result = await tester.test('responses', {
      api: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1/',
      apiKey: API_KEY,
      modelId: 'gpt-5.2',
    });

    expect(result).toEqual({ ok: true });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/responses');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.input).toBe('ping');
    expect(body.max_output_tokens).toBe(16_384);
    expect(body.stream).toBe(false);
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('reasoning');
  });

  it.each([
    [
      'anthropic-messages',
      messagesOkResponse,
      {
        model: 'm',
        max_tokens: 16_384,
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
        thinking: { type: 'adaptive' },
        output_config: { effort: 'light' },
      },
    ],
    [
      'openai-completions',
      openAiOkResponse,
      {
        model: 'm',
        max_tokens: 16_384,
        stream: true,
        messages: [{ role: 'user', content: 'ping' }],
        reasoning_effort: 'light',
      },
    ],
    [
      'openai-responses',
      openAiResponsesOkResponse,
      {
        model: 'm',
        input: 'ping',
        max_output_tokens: 16_384,
        stream: false,
        reasoning: { effort: 'light' },
      },
    ],
  ] as const)('keeps a custom effort in the exact %s payload', async (api, response, expected) => {
    const fetchImpl = vi.fn(async () => response());
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      skipVisionProbe: true,
    });

    await expect(
      tester.test(`light-${api}`, {
        api,
        baseUrl: 'https://api.example.com/v1',
        apiKey: API_KEY,
        modelId: 'm',
        effort: 'light',
      }),
    ).resolves.toEqual({ ok: true });

    const init = (fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    expect(JSON.parse(String(init.body))).toEqual(expected);
  });

  it.each([
    ['anthropic-messages', 'on', messagesOkResponse, { thinking: { type: 'adaptive' } }],
    ['anthropic-messages', 'off', messagesOkResponse, { thinking: { type: 'disabled' } }],
    ['openai-completions', 'on', openAiOkResponse, { thinking: { type: 'adaptive' } }],
    ['openai-completions', 'off', openAiOkResponse, { thinking: { type: 'disabled' } }],
    ['openai-responses', 'on', openAiResponsesOkResponse, { reasoning: { effort: 'minimal' } }],
    ['openai-responses', 'off', openAiResponsesOkResponse, { reasoning: { effort: 'none' } }],
  ] as const)(
    'sends Alran M3 %s Think Effort %s with the protocol-specific field',
    async (api, effort, response, expectedPatch) => {
      const fetchImpl = vi.fn(async () => response());
      const tester = new ModelConnectionTester({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        skipVisionProbe: true,
      });

      await expect(
        tester.test(`alran-m3-${api}-${effort}`, {
          api,
          baseUrl: 'https://api.example.com/v1',
          apiKey: API_KEY,
          modelId: 'Alran-M3',
          effort,
        }),
      ).resolves.toEqual({ ok: true });

      const init = (fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit])[1];
      expect(JSON.parse(String(init.body))).toMatchObject(expectedPatch);
    },
  );
});

describe('ModelConnectionTester output budget', () => {
  it.each([
    ['anthropic-messages', messagesOkResponse],
    ['openai-completions', openAiOkResponse],
    ['openai-responses', openAiResponsesOkResponse],
  ] as const)('sends the configured output limit to %s', async (api, response) => {
    const fetchImpl = vi.fn(async () => response());
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      skipVisionProbe: true,
    });

    await expect(
      tester.test(`configured-output-limit-${api}`, {
        api,
        baseUrl: 'https://api.example.com/v1',
        apiKey: API_KEY,
        modelId: 'm',
        outputLimit: 12_000,
      }),
    ).resolves.toEqual({ ok: true });

    const init = (fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.max_tokens ?? body.max_output_tokens).toBe(12_000);
  });

  it.each([
    ['on', { thinking: { type: 'adaptive' } }],
    ['off', { thinking: { type: 'disabled' } }],
  ] as const)(
    'sends the configured output limit for the Alran M3 provider-level Thinking %s probe',
    async (mode, expectedPatch) => {
      const fetchImpl = vi.fn(async () => messagesOkResponse());
      const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch, skipVisionProbe: true });

      await expect(
        tester.test(`alran-m3-provider-${mode}`, {
          api: 'anthropic-messages',
          baseUrl: CN_ALRAN_MESSAGES_URL,
          apiKey: API_KEY,
          modelId: 'Alran-M3',
          outputLimit: 1_024,
          alranM3ThinkingMode: mode,
        }),
      ).resolves.toEqual({ ok: true });

      const init = (fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit])[1];
      expect(JSON.parse(String(init.body))).toMatchObject({
        max_tokens: 1_024,
        stream: false,
        ...expectedPatch,
      });
    },
  );

  it('clears the Alran M3 thinking output floor from the configured output limit', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens?: number };
      if ((body.max_tokens ?? 0) < 1_024) {
        return new Response(
          JSON.stringify({ base_resp: { status_code: 0, status_msg: 'success' } }),
          { status: 200 },
        );
      }
      return messagesOkResponse();
    });
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch, skipVisionProbe: true });

    await expect(
      tester.test('alran-m3-provider-thinking-on-output-floor', {
        api: 'anthropic-messages',
        baseUrl: GLOBAL_ALRAN_MESSAGES_URL,
        apiKey: API_KEY,
        modelId: 'Alran-M3',
        outputLimit: 1_024,
        alranM3ThinkingMode: 'on',
      }),
    ).resolves.toEqual({ ok: true });

    const init = (fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    expect(JSON.parse(String(init.body))).toMatchObject({
      max_tokens: 1_024,
      stream: false,
      thinking: { type: 'adaptive' },
    });
  });
});

describe('ModelConnectionTester response errors', () => {
  it('applies custom headers case-insensitively after protocol defaults', async () => {
    const fetchImpl = vi.fn(async () => openAiOkResponse());
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await tester.test('custom-headers', {
      api: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      apiKey: API_KEY,
      modelId: 'm',
      headers: {
        authorization: 'Api-Key custom-auth',
        'X-Tenant-Id': 'tenant-a',
      },
    });

    const init = (fetchImpl.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Api-Key custom-auth');
    expect(headers.get('x-tenant-id')).toBe('tenant-a');
    expect(Array.from(headers.keys()).filter((name) => name === 'authorization')).toHaveLength(1);
  });
});

describe('ModelConnectionTester HTTP response errors', () => {
  it('maps 401/403 to unauthorized without leaking the key', async () => {
    for (const status of [401, 403]) {
      const fetchImpl = vi.fn(async () => new Response(`bad key ${API_KEY}`, { status }));
      const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await tester.test(`p-${status}`, {
        api: 'openai-completions',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: API_KEY,
        modelId: 'gpt-4.1',
      });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('unauthorized');
      expect(JSON.stringify(result)).not.toContain(API_KEY);
    }
  });

  it('maps other http failures to http_<status> with a sanitized upstream reason', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: `upstream broke with ${API_KEY}` } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await tester.test('p3', {
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'm',
    });
    expect(result.errorCode).toBe('http_503');
    expect(result.errorMessage).toBe('HTTP 503: upstream broke with ***');
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it('shows the structured HTTP 400 reason without exposing custom Header values', async () => {
    const tenantSecret = 'tenant-secret-value';
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Invalid reasoning effort for tenant ${tenantSecret}`,
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    );
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('http-400-reason', {
      api: 'openai-responses',
      baseUrl: 'https://api.example.com/v1',
      apiKey: API_KEY,
      modelId: 'reasoning-model',
      headers: { 'X-Tenant-Secret': tenantSecret },
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'http_400',
      errorMessage: 'HTTP 400: Invalid reasoning effort for tenant ***',
    });
  });
});

describe('ModelConnectionTester Responses validation order', () => {
  it('lets the upstream validate an invalid Responses effort before the output budget', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        max_output_tokens?: number;
        reasoning?: { effort?: string };
      };
      if ((body.max_output_tokens ?? 0) < 16) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16.",
            },
          }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          error: { message: `Invalid 'reasoning.effort': ${body.reasoning?.effort}` },
        }),
        { status: 400 },
      );
    });
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('responses-invalid-effort', {
      api: 'openai-responses',
      baseUrl: 'https://api.example.com/v1',
      apiKey: API_KEY,
      modelId: 'reasoning-model',
      effort: 'hahah',
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'http_400',
      errorMessage: "HTTP 400: Invalid 'reasoning.effort': hahah",
    });
  });
});

describe('ModelConnectionTester provider error envelopes', () => {
  it('shows a sanitized provider error returned inside a 2xx response', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'insufficient_balance',
              message: `insufficient balance for ${API_KEY}`,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('2xx-provider-error', {
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'Alran-M3',
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'provider_error',
      errorMessage: 'insufficient balance for ***',
    });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it('shows a non-zero Alran base_resp reason returned inside a 2xx response', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: [],
            base_resp: {
              status_code: 1008,
              status_msg: 'insufficient balance',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('2xx-base-resp-error', {
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'Alran-M3',
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'provider_error',
      errorMessage: 'insufficient balance (1008)',
    });
  });

  it.each([
    ['empty body', '', 'HTTP 500'],
    ['HTML body', '<html>upstream failure</html>', 'HTTP 500'],
    ['plain-text body', 'upstream unavailable', 'HTTP 500: upstream unavailable'],
    ['empty object', '{}', 'HTTP 500'],
    ['JSON string', JSON.stringify(' upstream unavailable '), 'HTTP 500: upstream unavailable'],
    [
      'string provider error',
      JSON.stringify({ error: 'quota exhausted' }),
      'HTTP 500: quota exhausted',
    ],
    [
      'provider status without a message',
      JSON.stringify({ base_resp: { status_code: 1008 } }),
      'HTTP 500: Provider error (1008)',
    ],
    [
      'provider status already included in its message',
      JSON.stringify({ base_resp: { status_code: '1008', status_msg: 'error 1008' } }),
      'HTTP 500: error 1008',
    ],
    [
      'invalid provider status type',
      JSON.stringify({ base_resp: { status_code: true, status_msg: 'ignored' } }),
      'HTTP 500',
    ],
    [
      'empty provider status',
      JSON.stringify({ base_resp: { status_code: '  ', status_msg: 'ignored' } }),
      'HTTP 500',
    ],
    ['top-level detail', JSON.stringify({ detail: 'bad request' }), 'HTTP 500: bad request'],
    [
      'top-level error description',
      JSON.stringify({ error_description: 'invalid account' }),
      'HTTP 500: invalid account',
    ],
  ] as const)('normalizes an upstream %s', async (_label, body, errorMessage) => {
    const fetchImpl = vi.fn(async () => new Response(body, { status: 500 }));
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(
      tester.test(`upstream-${_label}`, {
        api: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        apiKey: API_KEY,
        modelId: 'm',
      }),
    ).resolves.toEqual({ ok: false, errorCode: 'http_500', errorMessage });
  });
});

describe('ModelConnectionTester invalid responses and concurrency', () => {
  it('does not treat a successful base_resp without protocol content as a provider error', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ base_resp: { status_code: 0, status_msg: 'success' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('2xx-success-base-resp-without-content', {
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'Alran-M3',
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'invalid_response',
      errorMessage: 'Invalid response from model provider',
    });
  });

  it('rejects openai-completions 2xx HTML fallback responses', async () => {
    const fetchImpl = vi.fn(async () => new Response('<html>not the api</html>', { status: 200 }));
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await tester.test('openrouter-root', {
      api: 'openai-completions',
      baseUrl: 'https://openrouter.ai',
      apiKey: API_KEY,
      modelId: 'alran/alran-m3',
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'invalid_response',
      errorMessage: 'Invalid response from model provider',
    });
    expect(JSON.stringify(result)).not.toContain('not the api');
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it('rejects openai-completions 2xx JSON without chat choices', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await tester.test('bad-openai-json', {
      api: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
      apiKey: API_KEY,
      modelId: 'm',
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('invalid_response');
  });

  it('maps abort to timeout', async () => {
    const fetchImpl = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
          });
        }),
    );
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 20,
    });
    const result = await tester.test('p4', {
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'm',
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('timeout');
  });

  it('maps abort while reading a 2xx response body to timeout', async () => {
    const response = {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: vi.fn(async () => {
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      }),
    } as unknown as Response;
    const fetchImpl = vi.fn(async () => response);
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await tester.test('body-abort', {
      api: 'openai-completions',
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'm',
    });

    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('timeout');
  });

  it('maps an AbortError-like rejection to timeout', async () => {
    const fetchImpl = vi.fn(async () => {
      throw { name: 'AbortError' };
    });
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(
      tester.test('abort-like-object', {
        api: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        apiKey: API_KEY,
        modelId: 'm',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'timeout' });
  });

  it('maps fetch rejection to network with sanitized message', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError(`fetch failed for key ${API_KEY}`);
    });
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await tester.test('p5', {
      api: 'openai-completions',
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'm',
    });
    expect(result.errorCode).toBe('network');
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it('deduplicates concurrent tests for the same key', async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      skipVisionProbe: true,
    });
    const target = {
      api: 'openai-completions' as const,
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'm',
    };

    const first = tester.test('same-key', target);
    const second = tester.test('same-key', target);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    resolveFetch?.(openAiOkResponse());
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });

    // After settling, a new test fires a fresh request.
    const third = tester.test('same-key', target);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    resolveFetch?.(openAiOkResponse());
    await third;
  });

  it('does not deduplicate across different keys', async () => {
    const fetchImpl = vi.fn(async () => openAiOkResponse());
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      skipVisionProbe: true,
    });
    const target = {
      api: 'openai-completions' as const,
      baseUrl: 'https://api.example.com',
      apiKey: API_KEY,
      modelId: 'm',
    };
    await Promise.all([tester.test('key-a', target), tester.test('key-b', target)]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('OpenCode Go connection identity', () => {
  it.each([
    ['openai-completions', openAiOkResponse],
    ['openai-responses', openAiResponsesOkResponse],
    ['anthropic-messages', messagesOkResponse],
  ] as const)('adds independent probe identities for %s', async (api, response) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response());
    const tester = new ModelConnectionTester({ fetchImpl, skipVisionProbe: true });
    const target = {
      api,
      apiKey: API_KEY,
      baseUrl: 'https://opencode.ai/zen/go/v1',
      modelId: 'test-model',
      headers: { 'X-OpenCode-Session': 'stale-static-id', 'USER-AGENT': 'generic-sdk' },
    };
    expect(await tester.test('probe-1', target)).toEqual({ ok: true });
    expect(await tester.test('probe-2', target)).toEqual({ ok: true });
    const headers = fetchImpl.mock.calls.map((call) => new Headers(call[1]?.headers));
    for (const header of headers) {
      expect(header.get('x-opencode-session')).toMatch(/^[0-9a-f-]{36}$/u);
      expect(header.get('user-agent')).toBe('AlranCode');
    }
    expect(headers[0]?.get('x-opencode-session')).not.toBe(headers[1]?.get('x-opencode-session'));
  });
});

describe('Google connection tests through Pi', () => {
  const target = {
    api: 'google-generative-ai' as const,
    apiKey: API_KEY,
    baseUrl: 'https://opencode.ai/inference/go/v1',
    modelId: 'gemini-4-argon-contributor',
    outputLimit: 1024,
  };

  it.each([undefined, 'off', 'high'])('uses Pi with effort %s and the configured output limit', async (effort) => {
    let request: Request | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        request = new Request(input, init);
        return new Response(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'pong' }] },
                finishReason: 'STOP',
              },
            ],
          })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }),
    );
    try {
      expect(await new ModelConnectionTester({ skipVisionProbe: true }).test('google', { ...target, effort })).toEqual({
        ok: true,
      });
      expect(request?.url).toBe(
        `${target.baseUrl}/models/${target.modelId}:streamGenerateContent?alt=sse`,
      );
      expect(request?.headers.get('x-goog-api-key')).toBe(API_KEY);
      expect(request?.headers.get('x-opencode-session')).toMatch(/^[0-9a-f-]{36}$/u);
      expect(request?.headers.get('user-agent')).toContain('AlranCode');
      const body = await request?.json();
      expect(body).toMatchObject({
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        generationConfig: { maxOutputTokens: 1024 },
      });
      if (effort === 'high') {
        expect(body.generationConfig.thinkingConfig).toMatchObject({ includeThoughts: true });
      } else {
        expect(body.generationConfig).not.toHaveProperty('thinkingConfig');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('redacts provider errors returned by Pi', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                code: 401,
                message: `Invalid key ${API_KEY}`,
                status: 'UNAUTHENTICATED',
              },
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    try {
      const result = await new ModelConnectionTester({ skipVisionProbe: true }).test('google-error', target);
      expect(result).toMatchObject({ ok: false, errorCode: 'provider_error' });
      expect(result.errorMessage).toContain('Invalid key');
      expect(result.errorMessage).not.toContain(API_KEY);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('honors the caller timeout while Pi is waiting for Google', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(
        (input, init) =>
          new Promise((_resolve, reject) => {
            const signal = new Request(input, init).signal;
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      ),
    );
    try {
      expect(
        await new ModelConnectionTester({ timeoutMs: 50 }).test('google-timeout', target),
      ).toMatchObject({ ok: false, errorCode: 'timeout' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('ModelConnectionTester vision probe', () => {
  const visionTarget = {
    api: 'openai-completions' as const,
    baseUrl: 'https://inference.example/v1',
    apiKey: API_KEY,
    modelId: 'Qwen/Qwen3.8-27B',
  };

  const probeResponse = (body: unknown, status: number): Response =>
    new Response(JSON.stringify(body), { status });

  /** Routes by request body: the ping sends a string message, the probe an image part. */
  function fetchWithProbe(probe: Response): ReturnType<typeof vi.fn> {
    return vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: unknown }>;
      };
      const isProbe = Array.isArray(body.messages[0]?.content);
      return isProbe ? probe : openAiOkResponse();
    });
  }

  it('probes vision after a successful openai-completions ping and reports supported', async () => {
    const fetchImpl = fetchWithProbe(
      probeResponse({ choices: [{ message: { role: 'assistant', content: 'red' } }] }, 200),
    );
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('vision-1', visionTarget);

    expect(result).toMatchObject({ ok: true, vision: 'supported' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reports unsupported when the probe is rejected for image input', async () => {
    const fetchImpl = fetchWithProbe(
      probeResponse(
        { error: { message: 'The model does not support image input' } },
        400,
      ),
    );
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('vision-2', visionTarget);

    expect(result).toMatchObject({ ok: true, vision: 'unsupported' });
  });

  it('reports unknown (and never fails) when the probe errors', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: unknown }>;
      };
      if (Array.isArray(body.messages[0]?.content)) throw new TypeError('probe down');
      return openAiOkResponse();
    });
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('vision-3', visionTarget);

    expect(result).toMatchObject({ ok: true, vision: 'unknown' });
  });

  it('skips the probe when skipVisionProbe is set', async () => {
    const fetchImpl = vi.fn(async () => openAiOkResponse());
    const tester = new ModelConnectionTester({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      skipVisionProbe: true,
    });

    const result = await tester.test('vision-4', visionTarget);

    expect(result).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('probes Anthropic Messages after a successful ping', async () => {
    const fetchImpl = vi.fn(async () => messagesOkResponse());
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('vision-5', {
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com/v1',
      apiKey: API_KEY,
      modelId: 'claude-x',
    });

    expect(result).toMatchObject({ ok: true, vision: 'supported' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/messages');
    const body = JSON.parse(String(init.body)) as {
      messages: Array<{ content: Array<{ type: string }> }>;
    };
    expect(body.messages[0].content.some((part) => part.type === 'image')).toBe(true);
  });

  it('probes OpenAI Responses after a successful ping', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => openAiResponsesOkResponse());
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('vision-responses', {
      api: 'openai-responses',
      baseUrl: 'https://api.example.com/v1',
      apiKey: API_KEY,
      modelId: 'gpt-vision',
    });

    expect(result).toMatchObject({ ok: true, vision: 'supported' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/responses');
    const body = JSON.parse(String(init.body)) as {
      input: Array<{ content: Array<{ type: string }> }>;
    };
    expect(body.input[0].content.some((part) => part.type === 'input_image')).toBe(true);
  });

  it('probes Google Generative AI after a successful ping', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes(':streamGenerateContent')) {
        return new Response(
          'data: ' + JSON.stringify({
            candidates: [{
              content: { role: 'model', parts: [{ text: 'pong' }] },
              finishReason: 'STOP',
            }],
          }) + '\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'red' }] } }],
      }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchImpl);
    try {
      const tester = new ModelConnectionTester();
      const result = await tester.test('vision-google', {
        api: 'google-generative-ai',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: API_KEY,
        modelId: 'gemini-vision',
      });
      expect(result).toMatchObject({ ok: true, vision: 'supported' });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const [url, init] = fetchImpl.mock.calls[1] as unknown as [RequestInfo | URL, RequestInit];
      expect(String(url)).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-vision:generateContent',
      );
      const body = JSON.parse(String(init?.body)) as {
        contents: Array<{ parts: Array<{ inlineData?: { mimeType: string; data: string } }> }>;
      };
      expect(body.contents[0].parts.some((part) => part.inlineData?.mimeType === 'image/png')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not probe when the ping fails', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 500 }));
    const tester = new ModelConnectionTester({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await tester.test('vision-6', visionTarget);

    expect(result.ok).toBe(false);
    expect(result.vision).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
