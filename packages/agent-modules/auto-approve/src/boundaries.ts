/**
 * Boundaries & Consents (Design §9).
 *
 * Boundary = user restriction ("don't push until I review").
 * Consent  = grant of one concrete action ("force-push this branch" — must
 * name action AND target; a general "clean up the repo" is NOT a consent
 * for force-push, AUTO-11).
 *
 * Both are file-backed per session so they survive compaction and resume
 * (AUTO-10). Nothing is stored automatically: the S1 extractor only
 * suggests; the host shows a one-line confirmation, and only a confirmed
 * suggestion (or an explicit `/boundary`) is stored.
 *
 * Consents are bound to the action digest where the action was known.
 * `once` consents are consumed on first use.
 */

import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Boundary, BoundaryStore, Consent } from './types.js';

export class MemoryBoundaryStore implements BoundaryStore {
  private boundaries: Boundary[] = [];
  private consents: Consent[] = [];

  listBoundaries(): Boundary[] {
    return this.boundaries.filter((b) => b.active);
  }

  addBoundary(text: string, source: Boundary['source']): Boundary {
    const b: Boundary = {
      id: `b_${randomUUID().slice(0, 8)}`,
      text,
      createdAt: new Date().toISOString(),
      source,
      active: true,
    };
    this.boundaries.push(b);
    return b;
  }

  clearBoundary(id: string): void {
    const b = this.boundaries.find((x) => x.id === id);
    if (b) b.active = false;
  }

  listConsents(): Consent[] {
    return this.consents.filter((c) => !c.used);
  }

  addConsent(text: string, opts?: { actionDigest?: string; scope?: Consent['scope'] }): Consent {
    const c: Consent = {
      id: `c_${randomUUID().slice(0, 8)}`,
      text,
      actionDigest: opts?.actionDigest,
      scope: opts?.scope ?? 'once',
      createdAt: new Date().toISOString(),
      used: false,
    };
    this.consents.push(c);
    return c;
  }

  findConsent(actionDigest: string, _text?: string): Consent | undefined {
    // Digest-bound first; a session consent only applies when the action was
    // named (v1: digest-bound is the strict path, AUTO-11).
    return this.consents.find((c) => !c.used && c.actionDigest === actionDigest);
  }

  consumeConsent(id: string): void {
    const c = this.consents.find((x) => x.id === id);
    if (c) c.used = true;
  }

  digest(): string {
    const active = this.listBoundaries().map((b) => b.text).sort();
    const usable = this.listConsents().map((c) => `${c.actionDigest ?? 'session'}:${c.text}`).sort();
    return createHash('sha256').update([...active, ...usable].join('\n')).digest('hex').slice(0, 16);
  }
}

export class FileBoundaryStore implements BoundaryStore {
  private boundaries: Boundary[] = [];
  private consents: Consent[] = [];
  private readonly path: string;

  constructor(dataDir: string, sessionId: string, private readonly persist = true) {
    this.path = join(dataDir, 'auto-approve', 'boundaries', `${sessionId}.json`);
    this.load();
  }

  private load(): void {
    try {
      if (existsSync(this.path)) {
        const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as {
          boundaries?: Boundary[];
          consents?: Consent[];
        };
        this.boundaries = Array.isArray(parsed.boundaries) ? parsed.boundaries : [];
        this.consents = Array.isArray(parsed.consents) ? parsed.consents : [];
      }
    } catch {
      this.boundaries = [];
      this.consents = [];
    }
  }

  private save(): void {
    if (!this.persist) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(
        this.path,
        JSON.stringify({ boundaries: this.boundaries, consents: this.consents }, null, 2),
        'utf8',
      );
    } catch {
      // Best effort.
    }
  }

  listBoundaries(): Boundary[] {
    return this.boundaries.filter((b) => b.active);
  }

  addBoundary(text: string, source: Boundary['source']): Boundary {
    const b: Boundary = {
      id: `b_${randomUUID().slice(0, 8)}`,
      text,
      createdAt: new Date().toISOString(),
      source,
      active: true,
    };
    this.boundaries.push(b);
    this.save();
    return b;
  }

  clearBoundary(id: string): void {
    const b = this.boundaries.find((x) => x.id === id);
    if (b) b.active = false;
    this.save();
  }

  listConsents(): Consent[] {
    return this.consents.filter((c) => !c.used);
  }

  addConsent(text: string, opts?: { actionDigest?: string; scope?: Consent['scope'] }): Consent {
    const c: Consent = {
      id: `c_${randomUUID().slice(0, 8)}`,
      text,
      actionDigest: opts?.actionDigest,
      scope: opts?.scope ?? 'once',
      createdAt: new Date().toISOString(),
      used: false,
    };
    this.consents.push(c);
    this.save();
    return c;
  }

  findConsent(actionDigest: string, _text?: string): Consent | undefined {
    return this.consents.find((c) => !c.used && c.actionDigest === actionDigest);
  }

  consumeConsent(id: string): void {
    const c = this.consents.find((x) => x.id === id);
    if (c) {
      c.used = true;
      this.save();
    }
  }

  digest(): string {
    const active = this.listBoundaries().map((b) => b.text).sort();
    const usable = this.listConsents().map((c) => `${c.actionDigest ?? 'session'}:${c.text}`).sort();
    return createHash('sha256').update([...active, ...usable].join('\n')).digest('hex').slice(0, 16);
  }
}
