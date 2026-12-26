/**
 * Who may talk to the server: somebody who knows the token once, and then holds
 * the cookie. Host and Origin are checked on every request, so that a page from
 * elsewhere cannot use a browser that is signed in.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import path from 'node:path';

export const COOKIE = 'alran_web_session';

export function tokenFile(webDir: string): string {
  return path.join(webDir, 'token');
}

export function readOrCreateToken(webDir: string): string {
  const file = tokenFile(webDir);
  mkdirSync(webDir, { recursive: true, mode: 0o700 });
  try {
    const existing = readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{48,}$/u.test(existing)) {
      chmodSync(file, 0o600);
      return existing;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** `host:port` as it stands in a Host header or an Origin, taken apart. */
function authority(value: string): { name: string; port: string } | undefined {
  const url = URL.parse(`http://${value}`);
  if (!url || url.username || url.pathname !== '/' || url.search) return undefined;
  return { name: url.hostname.toLowerCase(), port: url.port || '80' };
}

export class Auth {
  private readonly session: string;

  constructor(
    readonly token: string,
    private readonly bound: { host: string; port: () => number },
  ) {
    this.session = createHmac('sha256', token).update('alran-web-session-v1').digest('hex');
  }

  acceptsToken(candidate: unknown): boolean {
    return typeof candidate === 'string' && same(candidate, this.token);
  }

  cookie(): string {
    return `${COOKIE}=${this.session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`;
  }

  clearedCookie(): string {
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  signedIn(request: IncomingMessage): boolean {
    return (request.headers.cookie ?? '').split(';').some((part) => {
      const [name, ...value] = part.trim().split('=');
      return name === COOKIE && same(value.join('='), this.session);
    });
  }

  private knownHost(name: string): boolean {
    const bare = name.replace(/^\[|\]$/gu, '');
    const bound = this.bound.host.toLowerCase();
    if (LOOPBACK.has(name) || bare === bound) return true;
    // Listening on every address: then any address of this machine, or its name.
    if (bound !== '0.0.0.0' && bound !== '::') return false;
    if (bare === hostname().toLowerCase()) return true;
    if (!isIP(bare)) return false;
    return Object.values(networkInterfaces()).some((list) =>
      list?.some((entry) => entry.address === bare),
    );
  }

  /**
   * Whether Host and Origin belong to this server. `localhost` and `127.0.0.1`
   * on the same port are the same place; any other host or port is foreign.
   */
  local(request: IncomingMessage, api: boolean): boolean {
    const host = authority(request.headers.host ?? '');
    if (!host || host.port !== String(this.bound.port()) || !this.knownHost(host.name)) return false;
    const origin = request.headers.origin;
    if (origin !== undefined) {
      const url = URL.parse(origin);
      if (!url || url.protocol !== 'http:') return false;
      const name = url.hostname.toLowerCase();
      const port = url.port || '80';
      if (port !== host.port) return false;
      if (name !== host.name && !(LOOPBACK.has(name) && LOOPBACK.has(host.name))) return false;
    }
    const site = request.headers['sec-fetch-site'];
    return !(api && (site === 'cross-site' || site === 'same-site') && origin === undefined);
  }
}
