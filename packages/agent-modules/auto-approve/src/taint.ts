/**
 * Taint registry (Design §6.2) — deterministic, session-scoped.
 *
 * Sources that taint: external (unregistered) MCP servers, peer/link
 * messages, mail, web from unlisted domains, foreign cloned repos, and any
 * probe warning. While tainted, the classes `external_effect`,
 * `deploy_infra`, `secret`, and `vcs_own` lose their fast paths, and on
 * T≤T3 a reviewer-allow becomes an ask. Local work (`read`, `local_write`,
 * `local_exec` in sandbox) stays untouched (AUTO-14).
 *
 * Taint ends with the session. The user can resolve per source ("dieser
 * Quelle vertrauen").
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TaintRegistry, TaintSource } from './types.js';

export interface TaintDetail {
  source: TaintSource;
  detail?: string;
  at: string;
}

export class MemoryTaintRegistry implements TaintRegistry {
  private details: TaintDetail[] = [];

  add(source: TaintSource, detail?: string): void {
    if (!this.details.some((d) => d.source === source)) {
      this.details.push({ source, detail, at: new Date().toISOString() });
    }
  }

  resolve(source: TaintSource): void {
    this.details = this.details.filter((d) => d.source !== source);
  }

  current(): TaintSource[] {
    return this.details.map((d) => d.source);
  }

  clear(): void {
    this.details = [];
  }

  listDetails(): TaintDetail[] {
    return [...this.details];
  }
}

/**
 * File-backed taint (persists across process restarts of the same session;
 * cleared on session end by the host).
 */
export class FileTaintRegistry implements TaintRegistry {
  private details: TaintDetail[] = [];
  private readonly path: string;

  constructor(dataDir: string, sessionId: string) {
    this.path = join(dataDir, 'auto-approve', 'taint', `${sessionId}.json`);
    this.load();
  }

  private load(): void {
    try {
      if (existsSync(this.path)) {
        const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as { details?: TaintDetail[] };
        this.details = Array.isArray(parsed.details) ? parsed.details : [];
      }
    } catch {
      this.details = [];
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(this.path, JSON.stringify({ details: this.details }, null, 2), 'utf8');
    } catch {
      // Best effort: taint is a safety signal, losing it on a broken fs
      // degrades to "less taint", which the probe re-establishes.
    }
  }

  add(source: TaintSource, detail?: string): void {
    if (!this.details.some((d) => d.source === source)) {
      this.details.push({ source, detail, at: new Date().toISOString() });
      this.save();
    }
  }

  resolve(source: TaintSource): void {
    this.details = this.details.filter((d) => d.source !== source);
    this.save();
  }

  current(): TaintSource[] {
    return this.details.map((d) => d.source);
  }

  clear(): void {
    this.details = [];
    this.save();
  }
}

/**
 * Effect classes that lose their fast path while tainted (Design §6.2).
 */
export const TAINT_BLOCKED_CLASSES = new Set(['external_effect', 'deploy_infra', 'secret', 'vcs_own']);

/**
 * Domain allowlist check for web taint (Design §6.2: trusted doku domains
 * do not taint).
 */
export function isTrustedDomain(domain: string, trustedDomains: string[]): boolean {
  const d = domain.toLowerCase();
  return trustedDomains.some((t) => {
    const td = t.toLowerCase();
    if (td.startsWith('*.')) return d.endsWith(td.slice(1)) || d === td.slice(2);
    return d === td || d.endsWith(`.${td}`);
  });
}

/** Digest of the current taint set (record field). */
export function taintDigest(sources: TaintSource[]): string {
  return createHash('sha256').update([...sources].sort().join(',')).digest('hex').slice(0, 16);
}
