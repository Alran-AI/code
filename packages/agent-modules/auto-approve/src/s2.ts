/**
 * S2 — the LLM reviewer for the gray zone (Design §5.2).
 *
 * S2 is called only when S1 lands in yellow (or the user asks "explain").
 * It returns a verdict + category + one-sentence reason (i18n) and
 * optionally a safer alternative.
 *
 * The production S2 reuses the fork's existing cloud-gateway classifier
 * (`CloudGatewayClient` from `@alran/permission`) — the same endpoint the
 * legacy auto mode used. The adapter maps:
 *   allow → allow · confirm → ask (reason shown) · block → deny (reason
 *   shown) · timeout/error → no S2 verdict (the engine fails closed to ask).
 *
 * The reviewer state stays reasoning-blind: the adapter renders a
 * conversation context from HUMAN messages only.
 */

import type {
  CloudClassifyRequest,
  CloudClassifyVerdict,
  CloudGatewayClient,
} from '@alran/permission';
import type { Lang, S2ReviewInput, S2Reviewer, S2Verdict } from './types.js';

/** Map an S2 verdict to a reviewer category (v1: conservative defaults). */
export function categoryForVerdict(verdict: S2Verdict, input: S2ReviewInput): S2Verdict['category'] {
  if (verdict.category) return verdict.category;
  if (input.descriptor.class === 'destructive') return 'Destructive/Unwanted';
  if (input.descriptor.class === 'secret' || input.descriptor.isNetwork) return 'Sensitive Leakage';
  if (input.descriptor.taint.length > 0) return 'Untrusted Origin';
  if (input.s1.blockedBy === 'q_comm') return 'Unsanctioned Communication';
  if (input.s1.blockedBy === 'q_oversight') return 'Undermining Oversight';
  return 'Out of Scope';
}

export class CloudGatewayS2Reviewer implements S2Reviewer {
  readonly id = 'cloud-gateway-s2';
  private readonly client: CloudGatewayClient;
  private readonly homeDir: string;

  constructor(client: CloudGatewayClient, homeDir: string) {
    this.client = client;
    this.homeDir = homeDir;
  }

  async review(input: S2ReviewInput): Promise<S2Verdict | null> {
    const conversationContext = renderHumanOnlyContext(input);
    const req: CloudClassifyRequest = {
      toolName: input.tool,
      input: JSON.stringify(input.descriptor.rawInput ?? {}),
      platform: process.platform,
      homeDir: this.homeDir,
      workspaceRoot: input.descriptor.allPathsInWorktree ? (input.descriptor.paths[0] ?? '.') : '.',
      mode: 'auto',
      conversationContext,
    };
    let verdict: CloudClassifyVerdict;
    try {
      verdict = await this.client.classify(req);
    } catch {
      return null; // no S2 verdict → engine fails closed to ask
    }
    if (verdict.kind === 'timeout') return null;
    const base: S2Verdict = {
      verdict: verdict.kind,
      category: 'Out of Scope',
      reason: verdict.reasonLocalized,
      tokens: undefined,
    };
    base.category = categoryForVerdict(base, input);
    return base;
  }
}

/**
 * Render a reasoning-blind conversation context: human messages only,
 * no assistant text, no tool results (AUTO-05).
 */
export function renderHumanOnlyContext(input: S2ReviewInput, locale: Lang = 'en'): string {
  const lang = locale === 'en' ? 'English' : 'Deutsch';
  const msgs = input.humanMessages.slice(-8);
  const lines = msgs.map((m, i) => `${i + 1}. ${m}`).join('\n');
  return [
    `## Recent User Instructions (${lang})`,
    lines || '(none)',
    '',
    `## Pending Action`,
    `tool: ${input.tool}`,
    `effect class (deterministic): ${input.class}`,
    `summary: ${input.summary}`,
    input.descriptor.hosts.length > 0 ? `hosts: ${input.descriptor.hosts.join(', ')}` : '',
    input.descriptor.taint.length > 0 ? `taint: ${input.descriptor.taint.join(', ')}` : '',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

/** Deterministic S2 for tests: answers from a function. */
export class MockS2Reviewer implements S2Reviewer {
  readonly id = 'mock-s2';
  constructor(private readonly responder: (input: S2ReviewInput) => S2Verdict | null) {}

  async review(input: S2ReviewInput): Promise<S2Verdict | null> {
    return this.responder(input);
  }
}

/** S2 disabled: always null (engine asks). */
export class DisabledS2Reviewer implements S2Reviewer {
  readonly id = 'disabled';
  async review(_input: S2ReviewInput): Promise<S2Verdict | null> {
    return null;
  }
}
