/** A small router and the files of the built browser app. No framework. */
import { createReadStream, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

export function setSecurityHeaders(response: ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
}

export function sendJson(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  const body = JSON.stringify(value ?? {});
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (body.length > 4_096 && String(request.headers['accept-encoding']).includes('gzip')) {
    headers['content-encoding'] = 'gzip';
    response.writeHead(status, headers).end(gzipSync(body));
    return;
  }
  response.writeHead(status, headers).end(body);
}

export async function readJson(
  request: IncomingMessage,
  limit = 40 * 1024 * 1024,
): Promise<Record<string, unknown>> {
  if (!String(request.headers['content-type']).startsWith('application/json')) {
    throw new HttpError(415, 'Send JSON.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'That is too large.');
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Said below.
  }
  throw new HttpError(400, 'That is not a JSON object.');
}

export interface Context {
  readonly params: Record<string, string>;
  readonly query: URLSearchParams;
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  body(): Promise<Record<string, unknown>>;
}

type Handler = (context: Context) => unknown;

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}

export class Router {
  private readonly routes: Route[] = [];

  on(method: string, pattern: string, handler: Handler): void {
    this.routes.push({ method, parts: pattern.split('/'), handler });
  }

  get(pattern: string, handler: Handler): void {
    this.on('GET', pattern, handler);
  }

  post(pattern: string, handler: Handler): void {
    this.on('POST', pattern, handler);
  }

  delete(pattern: string, handler: Handler): void {
    this.on('DELETE', pattern, handler);
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | undefined {
    const parts = pathname.split('/');
    for (const route of this.routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const matches = route.parts.every((expected, index) => {
        if (!expected.startsWith(':')) return expected === parts[index];
        try {
          params[expected.slice(1)] = decodeURIComponent(parts[index]!);
        } catch {
          return false;
        }
        return Boolean(parts[index]);
      });
      if (matches) return { handler: route.handler, params };
    }
    return undefined;
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.txt']);

/** A file of the app. A path without an extension is a page of the app: the start page. */
/** The app's own files are few and do not change while running: each is compressed once. */
const compressed = new Map<string, { changed: number; body: Buffer }>();

export function serveAsset(
  assetsDir: string,
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  let relative: string;
  try {
    relative = decodeURIComponent(pathname).replace(/^\/+/u, '');
  } catch {
    throw new HttpError(400, 'Bad path.');
  }
  if (!path.extname(relative)) relative = 'index.html';
  const file = path.resolve(assetsDir, relative);
  if (!file.startsWith(`${path.resolve(assetsDir)}${path.sep}`)) throw new HttpError(404, 'Not found.');
  let size: number;
  let changed: number;
  try {
    const info = statSync(file);
    if (!info.isFile()) throw new Error('not a file');
    size = info.size;
    changed = info.mtimeMs;
  } catch {
    if (relative === 'index.html') {
      throw new HttpError(503, 'The web app is not built. Run `pnpm build`.');
    }
    throw new HttpError(404, 'Not found.');
  }
  const extension = path.extname(file);
  response.setHeader('content-type', TYPES[extension] ?? 'application/octet-stream');
  response.setHeader(
    'cache-control',
    relative.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  );
  if (request.method === 'HEAD') {
    response.writeHead(200).end();
  } else if (
    COMPRESSIBLE.has(extension) &&
    size > 2_048 &&
    String(request.headers['accept-encoding']).includes('gzip')
  ) {
    let packed = compressed.get(file);
    if (packed?.changed !== changed) {
      packed = { changed, body: gzipSync(readFileSync(file)) };
      compressed.set(file, packed);
    }
    response.writeHead(200, { 'content-encoding': 'gzip', 'content-length': packed.body.length });
    response.end(packed.body);
  } else {
    response.writeHead(200);
    createReadStream(file).pipe(response);
  }
}
