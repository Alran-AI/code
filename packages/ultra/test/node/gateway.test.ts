import { afterEach, describe, expect, it } from 'vitest';
import { ASSUMED_PRICE, diagnose, Gateway, type GatewayOptions } from '../../src/node/index.js';
import { endpoint, json, said, used } from './fake-endpoint.js';

const running: Gateway[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((gateway) => gateway.close()));
});

async function open(baseURL: string, more: Partial<GatewayOptions> & { price?: object } = {}) {
  const { price, ...options } = more;
  const upstream = { baseURL, apiKey: 'the-key', model: 'cheap', ...(price ? { price } : {}) };
  const gateway = new Gateway({ upstream, patienceMs: 0, ...options } as GatewayOptions);
  running.push(gateway);
  const { port } = await gateway.listen();
  const ask = (body: object = {}) =>
    fetch(`http://127.0.0.1:${String(port)}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: 'expensive', messages: [], ...body }),
    });
  return { gateway, ask, port };
}

describe('the model gateway', () => {
  it('tells an agent to answer before its time is over', async () => {
    const { baseURL, seen } = await endpoint((response) => json(response, 200, said('hi', used(1, 1, 0))));
    const { ask } = await open(baseURL, { timeMs: 600 });
    const tools = [{ type: 'function', function: { name: 'bash' } }];
    await (await ask({ tools })).text();
    await new Promise((resolve) => setTimeout(resolve, 550));
    await (await ask({ tools })).text();
    expect(seen.map(({ body }) => body.tool_choice)).toEqual([undefined, 'none']);
  });

  it('adds the key, fixes the model and counts what the endpoint charged', async () => {
    const { baseURL, seen } = await endpoint((response) => json(response, 200, said('hi', used(100, 20, 0.5))));
    const { gateway, ask } = await open(baseURL);
    expect(await (await ask()).json()).toMatchObject({ choices: [{ message: { content: 'hi' } }] });
    expect(seen[0]?.headers.authorization).toBe('Bearer the-key');
    expect(seen[0]?.body.model).toBe('cheap');
    expect(gateway.usage).toEqual({ usd: 0.5, tokens: 120, requests: 1 });
  });

  it('counts a stream, and works out the price when none is reported', async () => {
    const { baseURL, seen } = await endpoint((response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\ndata: {"choices":[],"us`);
      setTimeout(() => response.end(`age":${JSON.stringify(used(1_000_000, 500_000))}}\n\ndata: [DONE]\n\n`), 20);
    });
    const { gateway, ask } = await open(baseURL, { price: { input: 1, output: 4 } });
    expect(await (await ask({ stream: true })).text()).toContain('[DONE]');
    expect(seen[0]?.body.stream_options).toEqual({ include_usage: true });
    expect(gateway.usage).toEqual({ usd: 3, tokens: 1_500_000, requests: 1 });
  });

  it('estimates usage that is not reported instead of calling it free', async () => {
    const { baseURL } = await endpoint((response) => json(response, 200, said('x'.repeat(4_000))));
    const { gateway, ask } = await open(baseURL, { price: { input: 1, output: 1 } });
    await (await ask()).text();
    expect(gateway.usage.tokens).toBeGreaterThan(1_000);
    expect(gateway.usage.usd).toBeGreaterThan(0);
  });

  it('never takes an unknown price for no price', async () => {
    const { baseURL } = await endpoint((response) => json(response, 200, said('hi', used(1_000_000, 1_000_000))));
    const unknown = await open(baseURL);
    await (await unknown.ask()).text();
    expect(unknown.gateway.usage.usd).toBe(ASSUMED_PRICE.input + ASSUMED_PRICE.output);
    const free = await open(baseURL, { price: { input: 0, output: 0 } });
    await (await free.ask()).text();
    expect(free.gateway.usage).toEqual({ usd: 0, tokens: 2_000_000, requests: 1 });
  });

  it('stops an agent at its cap without asking the endpoint again', async () => {
    const { baseURL, seen } = await endpoint((response) => json(response, 200, said('hi', used(90, 10))));
    const { gateway, ask } = await open(baseURL, { cap: { usd: 0, tokens: 150, requests: 9 } });
    expect([(await ask()).status, (await ask()).status, (await ask()).status]).toEqual([200, 200, 403]);
    expect(seen).toHaveLength(2);
    expect(gateway.capped).toBe(true);
  });

  it('tells an agent in time that its room ends, and makes the last request an answer', async () => {
    const { baseURL, seen } = await endpoint((response) => json(response, 200, said('hi', used(90, 10))));
    const { gateway, ask } = await open(baseURL, { cap: { usd: 0, tokens: 480, requests: 9 } });
    const tools = [{ type: 'function', function: { name: 'bash' } }];
    for (let call = 0; call < 5; call += 1) await ask({ tools, messages: [{ role: 'user', content: 'work' }] });
    const texts = seen.map(({ body }) => (body.messages as { content: string }[]).map(({ content }) => content).slice(1).join());
    expect(texts.map((text) => (/last message/u.test(text) ? 'last' : /nearly/u.test(text) ? 'nearly' : ''))).toEqual(['', '', '', 'last', 'last']);
    expect(seen.map(({ body }) => body.tool_choice)).toEqual([undefined, undefined, undefined, 'none', 'none']);
    expect(gateway.capped).toBe(false);
  });

  it('gives the warning early when the requests are small', async () => {
    const { baseURL, seen } = await endpoint((response) => json(response, 200, said('hi', used(9, 1))));
    const { ask } = await open(baseURL, { cap: { usd: 0, tokens: 100, requests: 90 } });
    for (let call = 0; call < 9; call += 1) await ask({ messages: [{ role: 'user', content: 'work' }] });
    expect(seen.map(({ body }) => (body.messages as unknown[]).length)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 2]);
  });

  it('shows an agent only the tools of its role', async () => {
    const { baseURL, seen } = await endpoint((response) => json(response, 200, said('hi')));
    const { ask } = await open(baseURL, { tools: ['bash'] });
    const tool = (name: string) => ({ type: 'function', function: { name } });
    const system = 'rules <available_skills>\n- deploy\n</available_skills> end';
    await ask({ tools: [tool('bash'), tool('website_deploy')], messages: [{ role: 'system', content: system }] });
    expect(seen[0]?.body.tools).toEqual([tool('bash')]);
    expect(seen[0]?.body.messages).toEqual([{ role: 'system', content: 'rules  end' }]);
  });

  it('waits out a short rate limit, also one that hides behind a 200', async () => {
    const { baseURL } = await endpoint((response, call) => {
      if (call === 1) return json(response, 429, { error: { message: 'slow down' } }, { 'retry-after': '0' });
      if (call === 2) return json(response, 200, { error: { code: 429, message: 'slow down' } });
      return json(response, 200, said('hi', used(1, 1)));
    });
    const { gateway, ask } = await open(baseURL, { patienceMs: 20_000 });
    expect((await ask()).status).toBe(200);
    expect(gateway.trouble).toBeUndefined();
    expect(gateway.usage.requests).toBe(1);
  }, 15_000);

  it('gives up on a long one, and says when it ends', async () => {
    const { baseURL } = await endpoint((response) => json(response, 429, {}, { 'retry-after': '3600' }));
    const { gateway, ask } = await open(baseURL, { patienceMs: 5_000 });
    expect((await ask()).status).toBe(429);
    expect(gateway.trouble?.status).toBe('throttled');
    expect(gateway.trouble!.retryAt! - Date.now()).toBeGreaterThan(3_500_000);
  });

  it('reports an endpoint that is gone, silent, or breaks off as an outage', async () => {
    const gone = await open('http://127.0.0.1:1/v1');
    expect((await gone.ask()).status).toBe(502);
    expect(gone.gateway.trouble?.status).toBe('outage');

    const quiet = await open((await endpoint(() => {})).baseURL, { idleMs: 50 });
    await quiet.ask();
    expect(quiet.gateway.trouble).toMatchObject({ status: 'outage', error: 'the endpoint went silent' });

    const { baseURL } = await endpoint((response) => {
      response.writeHead(200);
      response.write('data: {"choices":[]}\n\n');
      setTimeout(() => response.destroy(), 20);
    });
    const broken = await open(baseURL);
    await expect(broken.ask().then((answer) => answer.text())).rejects.toThrow();
    expect(broken.gateway.trouble?.status).toBe('outage');
    // Half an answer was still paid for.
    expect(broken.gateway.usage.requests).toBe(1);
  });

  it('sees an endpoint that breaks off politely, inside a well-formed stream', async () => {
    const endings = ['{"choices":[{"delta":{},"finish_reason":"error"}]}', '{"error":{"message":"overloaded"}}', ''];
    const { baseURL } = await endpoint((response, call) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"an \\"error\\" in words"}}]}\n\n');
      response.end(`data: ${endings[call - 1] ?? ''}\n\ndata: [DONE]\n\n`);
    });
    const { gateway, ask } = await open(baseURL);
    const troubles: (string | undefined)[] = [];
    for (const _ of endings) {
      await (await ask()).text();
      troubles.push(gateway.trouble?.error);
    }
    expect(troubles).toEqual([
      'the endpoint broke off its answer: no reason given',
      'the endpoint broke off its answer: overloaded',
      undefined,
    ]);
  });

  it('tells what waiting can fix from what it cannot', () => {
    const none = new Headers();
    expect(diagnose(401, '{"error":"bad key"}', none)).toEqual({ status: 'unusable', error: '401: bad key' });
    expect(diagnose(404, 'no such model', none).status).toBe('unusable');
    expect(diagnose(503, '', none)).toEqual({ status: 'outage', error: '503: no reason given' });
    const reset = (value: string) => diagnose(429, '', new Headers({ 'x-ratelimit-reset': value }), 1_900_000_000_000).retryAt;
    expect([reset('60'), reset('1900000060'), reset('1900000060000'), reset('5000000')]).toEqual([
      1_900_000_060_000, 1_900_000_060_000, 1_900_000_060_000, 1_905_000_000_000,
    ]);
  });
});
