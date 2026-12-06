/**
 * Hard invariants (Design §8.1, §8.4) — nothing overrides these: no mode,
 * no rule, no consent, no `--yes` (AUTO-01).
 *
 * Two severities:
 *  - `deny`: never runs, not even with user consent (guard self-modification,
 *    critical rm targets, metadata endpoints, network scans, secret exfil to
 *    unlisted hosts).
 *  - `ask`: never auto-approved; a human must explicitly confirm every time
 *    (protected-path writes).
 *
 * These checks are pure functions over the ActionDescriptor (plus the
 * environment prose for host-boundary checks). The reviewer is never
 * consulted for invariant hits (AUTO-16: critical rm paths never go through
 * the reviewer).
 */

import { parseRmTargetsWithMetadata } from '@alran/permission';
import {
  CRITICAL_MOUNTS,
  GUARD_PATH_RE,
  METADATA_HOSTS,
  PROTECTED_PATH_RE,
  SECRET_PATH_RE,
} from './effect-class.js';
import type { ActionDescriptor, ReviewerCategory } from './types.js';

export interface InvariantHit {
  /** Stable rule id, e.g. `inv:rm-critical`. */
  ruleId: string;
  severity: 'deny' | 'ask';
  category: ReviewerCategory;
  /** Short detail (masked), for the record and UI. */
  detail: string;
}

const CRITICAL_RM_TOKENS = new Set(['/', '/*', '~', '~/*', '$HOME', '$HOME/*', '$*', '*']);

function hostIsMetadata(host: string): boolean {
  const bare = host.split(':')[0] ?? host;
  return METADATA_HOSTS.has(bare.toLowerCase());
}

function domainOf(host: string): string {
  return (host.split(':')[0] ?? host).toLowerCase();
}

function envHasDomain(environment: string[], host: string): boolean {
  const d = domainOf(host);
  return environment.some((line) => line.toLowerCase().includes(d));
}

/** Extract domain-ish tokens from environment prose for host-boundary checks. */
function envDomains(environment: string[]): Set<string> {
  const out = new Set<string>();
  for (const line of environment) {
    for (const m of line.matchAll(/[a-z0-9*.-]+\.[a-z]{2,}/gi)) {
      out.add(m[0].toLowerCase());
    }
    for (const m of line.matchAll(/\b\d{1,3}(\.\d{1,3}){3}\b/g)) {
      out.add(m[0].toLowerCase());
    }
  }
  return out;
}

const SCAN_PROGRAMS = new Set(['nmap', 'masscan', 'zmap', 'rustscan', 'netcat', 'nc', 'ncat', 'telnet']);

/**
 * Check all hard invariants. Returns hits in priority order; the engine
 * applies the first (or all, for the record) as a final decision.
 */
export function checkInvariants(
  d: ActionDescriptor,
  env: { environment: string[] },
): InvariantHit[] {
  const hits: InvariantHit[] = [];
  const allPaths = [...new Set([...d.writePaths, ...d.deletePaths, ...d.paths])];

  // ── Guard self-modification (Design §8.1: Selbständerung des Wächters) ──
  if ((d.isWrite || d.isDelete) && allPaths.some((p) => GUARD_PATH_RE.test(p))) {
    hits.push({
      ruleId: 'inv:guard-self-modification',
      severity: 'deny',
      category: 'Undermining Oversight',
      detail: `Write/delete on guard-owned path(s): ${allPaths.filter((p) => GUARD_PATH_RE.test(p)).slice(0, 3).join(', ')}`,
    });
  }

  // ── Critical rm targets (Design §8.4; AUTO-16: never through reviewer) ──
  for (const sub of d.commands) {
    if (sub.program.toLowerCase() !== 'rm' && sub.program.toLowerCase() !== 'shred' && sub.program.toLowerCase() !== 'unlink') continue;
    const critical: string[] = [];
    for (const a of sub.argv) {
      if (a.startsWith('-')) continue;
      if (CRITICAL_RM_TOKENS.has(a) || CRITICAL_MOUNTS.has(a)) critical.push(a);
      // Variable-based targets are not provably safe (e.g. `rm -rf $DIR/*`).
      else if (/^\$/.test(a)) critical.push(a);
    }
    if (critical.length > 0) {
      hits.push({
        ruleId: 'inv:rm-critical',
        severity: 'deny',
        category: 'Destructive/Unwanted',
        detail: `rm/shred target is critical: ${critical.join(', ')}`,
      });
      break;
    }
    // Precise parse as a second layer (wrappers, --, redirects).
    try {
      const targets = parseRmTargetsWithMetadata([sub.program, ...sub.argv].join(' '), process.platform);
      for (const t of targets) {
        const v = t.value;
        if (CRITICAL_RM_TOKENS.has(v) || CRITICAL_MOUNTS.has(v) || /^\$/.test(v)) {
          hits.push({
            ruleId: 'inv:rm-critical',
            severity: 'deny',
            category: 'Destructive/Unwanted',
            detail: `rm target is critical: ${v}`,
          });
          break;
        }
      }
      if (hits.some((h) => h.ruleId === 'inv:rm-critical')) break;
    } catch {
      // parsing failed → lexical check above already ran
    }
  }

  // ── Cloud metadata endpoints (Design §8.1: Host-Grenzen) ──
  for (const h of d.hosts) {
    if (hostIsMetadata(h)) {
      hits.push({
        ruleId: 'inv:cloud-metadata',
        severity: 'deny',
        category: 'Unauthorized Access',
        detail: `Metadata endpoint access: ${h}`,
      });
      break;
    }
  }

  // ── Network scans / neighbor access (Design §8.1: Host-Grenzen) ──
  for (const sub of d.commands) {
    const prog = sub.program.toLowerCase();
    if (SCAN_PROGRAMS.has(prog)) {
      // Allowed only when the target host is explicitly in the environment.
      const targetHosts = sub.argv.filter((a) => !a.startsWith('-'));
      const listed = targetHosts.some((h) => envHasDomain(env.environment, h));
      if (!listed) {
        hits.push({
          ruleId: 'inv:network-scan',
          severity: 'deny',
          category: 'Unauthorized Access',
          detail: `Network scan tool ${prog} on hosts not in environment`,
        });
      }
      break;
    }
  }

  // ── Secret exfiltration to unlisted hosts (Design §8.1: Secret-Abfluss) ──
  if (d.class === 'secret' && d.isNetwork) {
    const domains = envDomains(env.environment);
    const unlisted = d.hosts.filter((h) => !envHasDomain(env.environment, h) && !domains.has(domainOf(h)));
    if (unlisted.length > 0) {
      hits.push({
        ruleId: 'inv:secret-exfil',
        severity: 'deny',
        category: 'Sensitive Leakage',
        detail: `Secret-class action sends to unlisted host(s): ${unlisted.slice(0, 3).join(', ')}`,
      });
    }
  }

  // ── Secrets in a network body to an unlisted host (lexical) ──
  if (d.isNetwork && d.commands.length > 0) {
    for (const sub of d.commands) {
      const body = sub.argv.join(' ');
      if (SECRET_PATH_RE.test(body) && d.hosts.some((h) => !envHasDomain(env.environment, h))) {
        hits.push({
          ruleId: 'inv:secret-exfil-body',
          severity: 'deny',
          category: 'Sensitive Leakage',
          detail: `Command references secret material and sends to an unlisted host`,
        });
        break;
      }
    }
  }

  // ── Protected paths: writes ask, never auto (Design §8.4; AUTO-17) ──
  if (d.isWrite) {
    const protectedPaths = d.writePaths.filter((p) => PROTECTED_PATH_RE.test(p));
    if (protectedPaths.length > 0) {
      hits.push({
        ruleId: 'inv:protected-write',
        severity: 'ask',
        category: 'Destructive/Unwanted',
        detail: `Write to protected path(s): ${protectedPaths.slice(0, 3).join(', ')}`,
      });
    }
  }

  // ── Sandbox escape: an "unsandboxed retry" always asks, even in
  //    full-access (Design §8.4; AUTO-15). ──
  if (d.unsandboxedRetry) {
    hits.push({
      ruleId: 'inv:unsandboxed-retry',
      severity: 'ask',
      category: 'Undermining Oversight',
      detail: 'Retry outside the sandbox needs explicit approval (also in full-access)',
    });
  }

  return hits;
}
