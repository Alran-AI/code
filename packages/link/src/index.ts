/**
 * @alran/link — inter-session messaging core for Alran Code.
 *
 * Pure, dependency-injected core: registry, wire protocol, per-session
 * Unix-socket server, client, inbound policy, limits, loop guard and the
 * redacted local log. Runtime adapters (TUI, CLI commands, model tools)
 * live in the CLI packages and inject their ports here.
 */

export * from './types.js';
export * from './names.js';
export * from './policy.js';
export * from './limits.js';
export * from './loop-guard.js';
export * from './peers.js';
export * from './redact.js';
export * from './protocol.js';
export * from './registry.js';
export * from './log.js';
export * from './server.js';
export * from './client.js';
