/**
 * Stands between the agents and the real endpoints, the same for every contestant.
 *
 * It counts what was used independently of Ultra, holds the keys, ends the trial
 * when the money is spent, and produces rate limits, errors and broken answers
 * on request. The path of a request starts with the id of the provider.
 */

import { createServer } from 'node:http';

/** A small seeded generator, so that a repeated trial meets the same trouble. */
export function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param providers `{ [id]: { baseURL, apiKey, models: { [model]: { cost? } } } }`
 * @param limit dollars after which every request is refused
 * @param faults `{ seed, throttled, broken, cut, outage: { afterMs, forMs } }`, shares from 0 to 1
 */
export async function startProxy({ providers, limit, faults }) {
  const used = { usd: 0, tokens: 0, requests: 0, throttled: 0, broken: 0, cut: 0, refused: 0 };
  const roll = random(faults?.seed ?? 1);
  const started = Date.now();
  const deny = (response, code, message, headers = {}) => {
    response.writeHead(code, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify({ error: { message, code } }));
  };

  const server = createServer(async (request, response) => {
    const [, id, rest] = /^\/([^/]+)(\/.*)$/u.exec(request.url ?? '') ?? [];
    const provider = providers[decodeURIComponent(id ?? '')];
    if (!provider || request.method !== 'POST') return deny(response, 404, 'unknown provider');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (used.usd >= limit) {
      used.refused += 1;
      return deny(response, 402, 'the budget of this trial is spent');
    }

    let cutAfter = Infinity;
    if (faults) {
      const age = Date.now() - started;
      const { outage, throttled = 0, broken = 0, cut = 0 } = faults;
      if (outage && age > outage.afterMs && age < outage.afterMs + outage.forMs) {
        used.broken += 1;
        return deny(response, 503, 'planted: the endpoint is down');
      }
      const dice = roll();
      if (dice < throttled) {
        used.throttled += 1;
        return deny(response, 429, 'planted: too many requests', { 'retry-after': '5' });
      }
      if (dice < throttled + broken) {
        used.broken += 1;
        return deny(response, 500, 'planted: internal error');
      }
      if (dice < throttled + broken + cut) cutAfter = 400;
    }

    const gone = new AbortController();
    response.once('close', () => gone.abort());
    try {
      const answer = await fetch(`${provider.baseURL.replace(/\/+$/u, '')}${rest}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}) },
        body,
        signal: gone.signal,
      });
      const pass = Object.fromEntries(['content-type', 'retry-after', 'x-ratelimit-reset'].flatMap((name) => (answer.headers.get(name) ? [[name, answer.headers.get(name)]] : [])));
      response.writeHead(answer.status, pass);
      let text = '';
      let sent = 0;
      for await (const chunk of answer.body ?? []) {
        // Usage comes last, so the end of the answer is enough.
        text = (text + Buffer.from(chunk).toString('utf8')).slice(-20_000);
        sent += chunk.length;
        if (sent > cutAfter) {
          used.cut += 1;
          response.destroy();
          break;
        }
        response.write(chunk);
      }
      response.end();
      if (answer.ok) count(used, text, body.length, priceOf(provider, body));
    } catch {
      if (response.headersSent) response.destroy();
      else deny(response, 502, 'the endpoint did not answer');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    used,
    url: (provider) => `http://127.0.0.1:${server.address().port}/${encodeURIComponent(provider)}`,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

function priceOf(provider, body) {
  try {
    return provider.models?.[JSON.parse(body.toString('utf8')).model]?.cost;
  } catch {
    return undefined;
  }
}

/** Adds the reported usage, or an estimate when an answer has none. */
export function count(used, text, sent, cost) {
  used.requests += 1;
  const last = [...text.matchAll(/"usage"\s*:\s*(\{(?:[^{}]|\{[^{}]*\})*\})/gu)].at(-1)?.[1];
  let usage;
  try {
    usage = last && JSON.parse(last);
  } catch {
    // Half an object: estimate instead.
  }
  const input = Number(usage?.prompt_tokens) || Math.ceil(sent / 4);
  const output = Number(usage?.completion_tokens) || (usage ? 0 : Math.ceil(text.length / 4));
  used.tokens += input + output;
  used.usd += typeof usage?.cost === 'number' ? usage.cost : cost ? (input * cost.input + output * cost.output) / 1e6 : 0;
}
