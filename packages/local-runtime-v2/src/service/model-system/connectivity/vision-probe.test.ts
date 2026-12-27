import { describe, expect, it, vi } from 'vitest';

import { probeModelVision } from './vision-probe.js';

const TARGET = {
  api: 'openai-completions' as const,
  baseUrl: 'https://inference.example/v1',
  apiKey: 'probe-key',
  modelId: 'Qwen/Qwen3.8-27B',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function completionResponse(): Response {
  return jsonResponse({
    id: 'chatcmpl_probe',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: 'red' }, finish_reason: 'stop' }],
  });
}

function lastBody(fetchImpl: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const call = fetchImpl.mock.calls[fetchImpl.mock.calls.length - 1] as [
    string,
    RequestInit,
  ];
  return JSON.parse(String(call[1].body)) as Record<string, unknown>;
}

describe('probeModelVision', () => {
  it('classifies a 200 completion as supported and sends the image content part', async () => {
    const fetchImpl = vi.fn(async () => completionResponse());
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('supported');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://inference.example/v1/chat/completions');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer probe-key');
    const body = JSON.parse(String(init.body)) as {
      model: string;
      stream: boolean;
      messages: Array<{ role: string; content: Array<{ type: string; image_url?: { url: string } }> }>;
    };
    expect(body.model).toBe(TARGET.modelId);
    expect(body.stream).toBe(false);
    const imagePart = body.messages[0].content.find((part) => part.type === 'image_url');
    expect(imagePart?.image_url?.url).toMatch(/^data:image\/png;base64,/);
  });

  it('sends thinking disabled so reasoning-by-default models are probed in a supported mode', async () => {
    const fetchImpl = vi.fn(async () => completionResponse());
    await probeModelVision(TARGET, { fetchImpl });
    const body = lastBody(fetchImpl);
    expect(body.thinking).toEqual({ type: 'disabled' });
  });

  it('classifies an explicit image-rejection 400 as unsupported', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: 'The model does not support image input' } }, 400),
    );
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unsupported');
    expect(result.detail).toContain('does not support image input');
  });

  it('classifies a plain-text multimodal rejection 415 as unsupported', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('This endpoint does not accept multimodal content', { status: 415 }),
    );
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unsupported');
  });

  it('stays unknown when the image rejection is conditional on the reasoning mode', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            message: 'Image input is not supported when thinking is enabled for this model',
          },
        },
        400,
      ),
    );
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unknown');
    expect(result.detail).toContain('HTTP 400');
  });

  it('stays unknown for an image error without an explicit negation', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: 'Failed to decode the image' } }, 400),
    );
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unknown');
  });

  it('does not classify malformed image payloads as unsupported capability', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: 'Invalid image payload: expected a supported image format' } }, 400),
    );
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unknown');
  });

  it('retries without the thinking field when the server rejects it as unknown', async () => {
    const fetchImpl = vi
      .fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body.thinking !== undefined) {
          return jsonResponse(
            { error: { message: "Unrecognized request field: 'thinking'" } },
            400,
          );
        }
        return completionResponse();
      });
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('supported');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchImpl.mock.calls[0][1].body)) as Record<
      string,
      unknown
    >;
    expect(firstBody.thinking).toEqual({ type: 'disabled' });
    const secondBody = JSON.parse(String(fetchImpl.mock.calls[1][1].body)) as Record<
      string,
      unknown
    >;
    expect(secondBody.thinking).toBeUndefined();
  });

  it('reports unsupported when the fallback request is explicitly rejected for image input', async () => {
    const fetchImpl = vi
      .fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body.thinking !== undefined) {
          return jsonResponse({ error: { message: "Unknown parameter: thinking" } }, 400);
        }
        return jsonResponse(
          { error: { message: 'The model does not support image input' } },
          400,
        );
      });
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unsupported');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry non-thinking validation errors', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: 'Invalid API key format' } }, 400),
    );
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unknown');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stays unknown for auth, server, and rate-limit failures', async () => {
    for (const status of [401, 403, 404, 429, 500, 503]) {
      const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: 'boom' } }, status));
      const result = await probeModelVision(TARGET, { fetchImpl });
      expect(result.state).toBe('unknown');
    }
  });

  it('stays unknown on network errors', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unknown');
    expect(result.detail).toContain('fetch failed');
  });

  it('stays unknown when the probe times out', async () => {
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    ) as unknown as typeof fetch;
    const result = await probeModelVision(TARGET, { fetchImpl, timeoutMs: 10 });
    expect(result.state).toBe('unknown');
    expect(result.detail).toContain('timed out');
  });

  it('stays unknown when the fallback request times out', async () => {
    const first = jsonResponse({ error: { message: 'Unknown parameter: thinking' } }, 400);
    const fetchImpl = vi
      .fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body.thinking !== undefined) return first;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        });
      }) as unknown as typeof fetch;
    const result = await probeModelVision(TARGET, { fetchImpl, timeoutMs: 10 });
    expect(result.state).toBe('unknown');
    expect(result.detail).toContain('timed out');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('sends an Anthropic Messages base64 image block', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'red' }],
    }));
    const result = await probeModelVision({
      ...TARGET,
      api: 'anthropic-messages',
      baseUrl: 'https://api.example.com/v1',
      modelId: 'claude-sonnet',
    }, { fetchImpl });
    expect(result.state).toBe('supported');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/messages');
    const headers = new Headers(init.headers);
    expect(headers.get('x-api-key')).toBe('probe-key');
    const body = JSON.parse(String(init.body)) as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };
    expect(body.messages[0].content).toContainEqual({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: expect.any(String),
      },
    });
  });

  it('sends an OpenAI Responses input_image content item', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      id: 'resp_probe',
      object: 'response',
      output: [],
    }));
    const result = await probeModelVision({
      ...TARGET,
      api: 'openai-responses',
      baseUrl: 'https://api.example.com/v1',
      modelId: 'gpt-vision',
    }, { fetchImpl });
    expect(result.state).toBe('supported');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/responses');
    const body = JSON.parse(String(init.body)) as {
      input: Array<{ content: Array<Record<string, unknown>> }>;
    };
    const image = body.input[0].content.find((part) => part.type === 'input_image');
    expect(image).toMatchObject({
      type: 'input_image',
      image_url: expect.stringMatching(/^data:image\\/png;base64,/u),
      detail: 'low',
    });
  });

  it('sends a Google Generative AI inlineData image part', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      candidates: [{ content: { role: 'model', parts: [{ text: 'red' }] } }],
    }));
    const result = await probeModelVision({
      ...TARGET,
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      modelId: 'gemini-vision',
    }, { fetchImpl });
    expect(result.state).toBe('supported');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-vision:generateContent',
    );
    const headers = new Headers(init.headers);
    expect(headers.get('x-goog-api-key')).toBe('probe-key');
    const body = JSON.parse(String(init.body)) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
    };
    const image = body.contents[0].parts.find((part) => part.inlineData !== undefined);
    expect(image?.inlineData).toMatchObject({
      mimeType: 'image/png',
      data: expect.any(String),
    });
  });

  it('does not trust a malformed 2xx response as proof of vision support', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unknown');
  });

  it('redacts provider credentials from probe rejection details', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      error: { message: 'API key probe-key: image input is not supported' },
    }, 400));
    const result = await probeModelVision(TARGET, { fetchImpl });
    expect(result.state).toBe('unsupported');
    expect(result.detail).not.toContain('probe-key');
    expect(result.detail).toContain('***');
  });
});
