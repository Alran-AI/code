/**
 * Loaded into every process of a test sandbox: nothing leaves this machine.
 * Loopback stays open, because the web server, the Ultra gateway and the mock
 * model all listen there.
 */
import { Socket } from 'node:net';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const originalFetch = globalThis.fetch;
const originalConnect = Socket.prototype.connect;

const guard = (delegate) => (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (LOOPBACK.has(url.hostname)) return delegate(input, init);
  return Promise.resolve(new Response('{"error":"offline test"}', { status: 503 }));
};
let installed = guard(originalFetch);
Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  enumerable: true,
  get: () => installed,
  set: (value) => {
    if (typeof value === 'function' && value !== installed) installed = guard(value);
  },
});
Socket.prototype.connect = function connect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host =
    first && typeof first === 'object' ? (first.path ? undefined : (first.host ?? 'localhost')) : typeof args[1] === 'string' ? args[1] : undefined;
  if (host !== undefined && !LOOPBACK.has(host)) throw new Error(`Offline test: no connection to ${host}`);
  return Reflect.apply(originalConnect, this, args);
};
