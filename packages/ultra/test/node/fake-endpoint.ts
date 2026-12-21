import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll } from 'vitest';

export interface Seen {
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

const open: (() => void)[] = [];
afterAll(() => open.forEach((close) => close()));

/** An endpoint that speaks chat completions and answers as told, call by call. */
export async function endpoint(
  answer: (response: ServerResponse, call: number, seen: Seen) => void,
): Promise<{ readonly baseURL: string; readonly seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += String(chunk); });
    request.on('end', () => {
      const entry = { headers: request.headers, body: JSON.parse(body) as Record<string, unknown> };
      seen.push(entry);
      answer(response, seen.length, entry);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  open.push(() => { server.closeAllConnections(); server.close(); });
  return { baseURL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`, seen };
}

export function json(response: ServerResponse, code: number, body: unknown, headers = {}): void {
  response.writeHead(code, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

export const said = (content: string, usage?: object) => ({
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  ...(usage ? { usage } : {}),
});

export const used = (input: number, output: number, cost?: number) => ({
  prompt_tokens: input,
  completion_tokens: output,
  ...(cost === undefined ? {} : { cost }),
});
