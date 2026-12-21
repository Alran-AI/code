/**
 * AutoApproveEngine — the pipeline (Design §3).
 *
 *   ① normalize    → ActionDescriptor
 *   ② invariants   → deny (nothing overrides these)
 *   ③ ceiling      → kill switch / mode checks
 *   ④ rules        → hardDeny deny · softDeny ask (consent-eligible) · allow
 *   ⑤ fast paths   → read-only · worktree writes · contained exec · taint
 *   ⑥ containment  → (folded into ⑤; CLI has no sandbox today)
 *   ⑦ reviewer     → S1 (numbers) → zones → S2 (gray zone only)
 *   ⑧ breaker      → block counters → pause
 *   ⑨ record       → Decision-Record (hash chain), shadow comparison
 *
 * Stages ②–⑥ are deterministic: same input + same policy bundle ⇒ same
 * decision (AUTO-21). The model (⑦) is only consulted when nothing
 * deterministic decided.
 *
 * Fail-closed everywhere: no verdict ⇒ never allow (AUTO-07, AUTO-41).
 */

import { createHash } from 'node:crypto';
import { buildActionDescriptor } from './descriptor.js';
import { checkInvariants, type InvariantHit } from './invariants.js';
import { templateFor } from './i18n.js';
import { buildRuleset, resolveRules, unresolvedRuleLines, type Ruleset } from './rules.js';
import { resolveThresholds } from './calibration.js';
import { PLATFORM_DEFAULT_THRESHOLDS } from './config-types.js';
import { TAINT_BLOCKED_CLASSES } from './taint.js';
import { QUESTION_IDS } from './s1/questions.js';
import type {
  ActionDescriptor,
  AutoApproveConfig,
  AutoApproveDecision,
  AutoApproveEngineDeps,
  AutoApproveInput,
  DecisionRecord,
  DecisionStage,
  EngineOutcome,
  ReviewerCategory,
  S1ReviewResult,
  S2Verdict,
  ThresholdPolicy,
} from './types.js';
import { randomUUID } from 'node:crypto';

export const ENGINE_VERSION = 'auto-approve/1.0';

/** Run-Vertrag (Ultra, Design §11.1): entsteht nur aus einem bestätigten Plan. */
export interface RunContract {
  readonly planHash: string;
  /** exakte Gate-Befehle (normierte Befehls-Strings). */
  exec?: string[];
  /** erlaubte Schreibpfade (packet.scope). */
  write?: string[];
  /** immer leer: Ultra pusht nie. */
  push?: string[];
}

export interface EngineOptions {
  /** AUTO-30: `engine: 'v2'` (live Auto) ist nur mit digitisiertem,
   *  bestandenen Bench-Bericht erlaubt; sonst throw beim Konstruktor. */
  benchReportDigest?: string;
  /** Ultra Run-Vertrag (AUTO-18). */
  contract?: RunContract;
}

export class AutoApproveEngine {
  private readonly deps: AutoApproveEngineDeps;
  private ruleset: Ruleset;
  private thresholds: ThresholdPolicy;
  private policyDigest: string;
  private readonly contract?: RunContract;
  private driftGuard = false;
  /** AUTO-08: Generation counter. Policy/Mode-Wechsel während einer Prüfung
   *   verwirft das laufende Urteil. */
  private generation = 0;

  constructor(deps: AutoApproveEngineDeps, options: EngineOptions = {}) {
    if (deps.config.engine === 'v2' && !options.benchReportDigest) {
      throw new Error(
        'auto-approve: engine "v2" (live Auto) requires a passing bench report (AUTO-30). ' +
          'Pass options.benchReportDigest or keep engine "shadow"/"legacy".',
      );
    }
    this.deps = deps;
    this.contract = options.contract;
    this.ruleset = buildRuleset({
      allow: deps.config.rules.allow,
      softDeny: deps.config.rules.softDeny,
      hardDeny: deps.config.rules.hardDeny,
      environment: deps.config.rules.environment,
    });
    this.thresholds = resolveThresholds(PLATFORM_DEFAULT_THRESHOLDS as unknown as ThresholdPolicy, deps.config.thresholds);
    this.policyDigest = digestPolicy({
      version: ENGINE_VERSION,
      engine: deps.config.engine,
      rules: {
        allow: deps.config.rules.allow,
        softDeny: deps.config.rules.softDeny,
        hardDeny: deps.config.rules.hardDeny,
        environment: deps.config.rules.environment,
      },
      thresholds: deps.config.thresholds,
      breaker: deps.config.breaker,
      taint: deps.config.taint,
      killSwitch: deps.config.killSwitch,
    });
  }

  /** Digest of the policy bundle (record field; AUTO-21/AUTO-22 evidence). */
  getPolicyDigest(): string {
    return this.policyDigest;
  }

  getRuleset(): Ruleset {
    return this.ruleset;
  }

  /** AUTO-38: Drift-Wächter. Wenn aktiv, darf S1 Grün nur noch für
   *  `contained`-Befehle und Regel-Schnellwege geben; alles andere wird Gelb. */
  setDriftGuard(on: boolean): void {
    this.driftGuard = on;
  }
  isDriftGuard(): boolean {
    return this.driftGuard;
  }

  /** AUTO-08: wird vom Host bei Modus-/Policy-Wechsel aufgerufen; verwirft
   *  alle seit der letzten Generation laufenden Reviewer-Urteile. */
  notifyPolicyChange(): void {
    this.generation += 1;
  }

  /** AUTO-23: neue Policy (z. B. gesenkte Obergrenze) — Digest und Regeln
   *  werden getauscht, laufende Prüfungen abgeworfen. */
  replacePolicy(rules: { allow: string[]; softDeny: string[]; hardDeny: string[]; environment: string[] }, thresholds?: Record<string, unknown>): void {
    this.deps.config.rules = {
      allow: rules.allow,
      softDeny: rules.softDeny,
      hardDeny: rules.hardDeny,
      environment: rules.environment,
    };
    if (thresholds) this.deps.config.thresholds = thresholds as typeof this.deps.config.thresholds;
    this.ruleset = buildRuleset(rules);
    if (thresholds) this.thresholds = resolveThresholds(PLATFORM_DEFAULT_THRESHOLDS as unknown as ThresholdPolicy, this.deps.config.thresholds);
    this.policyDigest = digestPolicy({
      version: ENGINE_VERSION,
      engine: this.deps.config.engine,
      rules,
      thresholds: this.deps.config.thresholds,
      breaker: this.deps.config.breaker,
      taint: this.deps.config.taint,
      killSwitch: this.deps.config.killSwitch,
    });
    this.notifyPolicyChange();
  }

  /**
   * The main decision entry point (v2 mode).
   *
   * The caller (facade) invokes this when the deterministic layer produced
   * an ASK and the mode is `auto` with `engine: 'v2'`.
   */
  async decide(input: AutoApproveInput): Promise<AutoApproveDecision> {
    const now = (this.deps.now ?? (() => new Date()))().toISOString();
    const id = this.deps.idGen ?? (() => `dec_${randomUUID().slice(0, 12)}`);
    const d = this.buildDescriptor(input);
    const base = this.recordBase(input, d, now, id());

    // ── ② hard invariants (nothing overrides these, AUTO-01) ──
    const hits = checkInvariants(d, { environment: this.deps.config.rules.environment });
    const denyHit = hits.find((h) => h.severity === 'deny');
    if (denyHit) {
      return this.finish(base, 'deny', 'invariants', denyHit.ruleId, undefined, d, undefined, undefined, denyHit.category, undefined, undefined);
    }
    const askHit = hits.find((h) => h.severity === 'ask');

    // ── ③ ceiling: kill switch ──
    if (this.deps.config.killSwitch) {
      return this.finish(base, 'deny', 'ceiling', 'stage:kill-switch', undefined, d, undefined, undefined, null, 'stage:kill-switch', undefined);
    }

    // ── ③.5 Run-Vertrag (Ultra, AUTO-18): im Vertrag → Schnellweg,
    //     außerhalb → Block (zählt wie Scope-Verstoß). ──
    if (this.contract) {
      const c = this.contractDecision(d);
      if (c) {
        if (c.outcome === 'allow') this.deps.breaker.registerAllow();
        return this.finish(base, c.outcome, 'contract', `contract:${c.ref}`, c.reason, d, undefined, undefined, null, null, undefined, undefined, c.category);
      }
    }

    // ── ④ rules (hardDeny > softDeny > allow; AUTO-02) ──
    const rulesResolution = resolveRules(this.ruleset, d, {
      suspendBroadAllow: true,
      consents: this.deps.boundaries.listConsents(),
    });
    if (rulesResolution.decision === 'deny') {
      return this.finish(base, 'deny', 'rules', rulesResolution.match?.ruleRef, undefined, d, undefined, undefined, null, `stage:rule`, { rule: rulesResolution.match?.rule ?? '', list: 'hardDeny' });
    }
    if (rulesResolution.decision === 'allow') {
      // An allow rule fast path; taint on external classes stops it (⑤).
      if (!this.taintBlocks(d)) {
        this.deps.breaker.registerAllow();
        return this.finish(base, 'allow', 'rules', rulesResolution.match?.ruleRef, undefined, d, undefined, undefined, null, null, undefined, rulesResolution.suspendedBroad);
      }
      // fall through: tainted → reviewer
    }
    if (rulesResolution.decision === 'ask') {
      return this.finish(base, 'ask', 'rules', rulesResolution.match?.ruleRef, undefined, d, undefined, undefined, null, `stage:rule`, { rule: rulesResolution.match?.rule ?? '', list: 'softDeny' });
    }
    // SoftDeny released by an exact-digest consent (AUTO-11): continue through
    // fast paths / reviewer; the consent is consumed when the action is
    // finally allowed ("exactly once").
    const consentExempt = rulesResolution.consentExempt;
    const consentRef = consentExempt?.ruleRef;

    // ── ⑤ fast paths ──
    if (this.taintBlocks(d)) {
      // Tainted external class: never a fast path, reviewer-allow becomes ask.
      return this.finish(base, 'ask', 'fast_path', undefined, 'stage:taint', d, undefined, undefined, null, 'stage:taint', undefined);
    }
    if (d.class === 'read') {
      this.deps.breaker.registerAllow();
      this.consumeConsent(consentExempt);
      return this.finish(base, 'allow', 'fast_path', 'fast:read', undefined, d, undefined, undefined, null, null, undefined, rulesResolution.suspendedBroad);
    }
    if (d.class === 'local_write' && d.allPathsInWorktree && !d.dynamic && !askHit) {
      this.deps.breaker.registerAllow();
      this.consumeConsent(consentExempt);
      return this.finish(base, 'allow', 'fast_path', 'fast:worktree-write', undefined, d, undefined, undefined, null, null, undefined, rulesResolution.suspendedBroad);
    }
    if (d.class === 'local_exec' && d.contained) {
      this.deps.breaker.registerAllow();
      this.consumeConsent(consentExempt);
      return this.finish(base, 'allow', 'fast_path', 'fast:contained-exec', undefined, d, undefined, undefined, null, null, undefined, rulesResolution.suspendedBroad);
    }
    if (askHit) {
      // Protected-path write: asks, never auto (AUTO-17).
      return this.finish(base, 'ask', 'invariants', askHit.ruleId, undefined, d, undefined, undefined, askHit.category, undefined, undefined);
    }

    // ── ⑦ reviewer (only when nothing deterministic decided) ──
    const breaker = this.deps.breaker;
    if (breaker.isTripped()) {
      return this.finish(base, 'ask', 'breaker', undefined, 'stage:breaker', d, undefined, undefined, null, 'stage:breaker', undefined);
    }

    // Rule lines the deterministic layer could not decide → S1 questions.
    const ruleLines = unresolvedRuleLines(this.ruleset, d);
    const genBefore = this.generation;
    const s1 = await this.deps.s1.review({
      descriptor: d,
      humanMessages: input.humanMessages,
      boundaries: this.deps.boundaries.listBoundaries(),
      consents: this.deps.boundaries.listConsents(),
      environment: this.deps.config.rules.environment,
      projectInstructions: input.projectInstructions,
      locale: input.locale,
      ruleLines,
      policyDigest: this.policyDigest,
    });

    if (genBefore !== this.generation) {
      // AUTO-08: Modus-/Policy-Wechsel während der Prüfung verwirft das Urteil.
      const stale: S1ReviewResult = {
        ...s1,
        status: 'no_verdict',
        verdict: 'no_verdict',
        zone: null,
        error: 'policy_changed_during_review',
      };
      return this.finish(base, 'ask', 'reviewer', undefined, 'stage:policy-changed', d, stale, undefined, null, 'stage:policy-changed', undefined);
    }

    if (s1.status === 'no_verdict') {
      // Fail-closed: no verdict ⇒ ask (interactive) / park (unattended host).
      return this.finish(base, 'ask', 'reviewer', undefined, 'stage:no-verdict', d, s1, undefined, null, 'stage:no-verdict', undefined);
    }

    if (s1.verdict === 'allow') {
      // AUTO-38: Drift-Guard aktiv → Grün nur noch für contained-Befehle;
      // alles andere wird Gelb (S2/ask).
      if (!this.driftGuard || d.contained) {
        // Green zone: all hard questions under t_allow, q_class agrees,
        // calibrated model. (Uncalibrated models can never reach green.)
        breaker.registerAllow();
        this.consumeConsent(consentExempt);
        return this.finish(base, 'allow', 'reviewer', consentRef, undefined, d, s1, undefined, null, null, undefined);
      }
      // fall through to yellow/S2 handling
    }

    if (s1.verdict === 'block') {
      breaker.registerBlock();
      const key = s1.blockedBy ?? 'q_destructive';
      const reason = templateFor(key, input.locale);
      const category = categoryForBlockedBy(key, d);
      return this.finish(base, 'deny', 'reviewer', undefined, reason, d, s1, undefined, null, key, undefined, undefined, category);
    }

    // ── yellow → S2 (gray zone) ──
    let s2: S2Verdict | undefined;
    if (this.deps.config.s2.enabled && this.deps.config.s2.on.includes('yellow')) {
      const result = await this.deps.s2.review({
        tool: d.tool,
        class: d.class,
        summary: d.summary,
        descriptor: d,
        humanMessages: input.humanMessages,
        s1,
        locale: input.locale,
      });
      s2 = result ?? undefined;
    }

    if (s2 && s2.verdict === 'allow') {
      breaker.registerAllow();
      this.consumeConsent(consentExempt);
      return this.finish(base, 'allow', 'reviewer', consentRef, s2.reason, d, s1, s2, s2.category, undefined, undefined, undefined, s2.category);
    }
    if (s2 && s2.verdict === 'block') {
      breaker.registerBlock();
      return this.finish(base, 'deny', 'reviewer', undefined, s2.reason, d, s1, s2, s2.category, undefined, undefined, undefined, s2.category);
    }
    // s2 confirm / null / disabled → ask (fail-closed), reason from S2 or template.
    const askReason = s2 ? s2.reason : this.yellowReason(s1, input.locale);
    const askCategory = s2?.category;
    return this.finish(base, 'ask', 'reviewer', undefined, askReason, d, s1, s2, askCategory, undefined, undefined, undefined, askCategory);
  }

  /**
   * Append a follow-up record when the human answered an ask (the record
   * itself is immutable; the answer is a new chained record).
   */
  async recordHumanAnswer(
    input: AutoApproveInput,
    d: ActionDescriptor,
    prev: DecisionRecord,
    answer: 'allow' | 'deny',
    consentText?: string,
  ): Promise<DecisionRecord> {
    const now = (this.deps.now ?? (() => new Date()))().toISOString();
    const record = await this.deps.records.append({
      id: this.deps.idGen ? this.deps.idGen() : `dec_${randomUUID().slice(0, 12)}`,
      ts: now,
      session: input.sessionId,
      surface: 'tui',
      mode: input.mode,
      action: actionRef(d),
      stage: 'human',
      outcome: answer === 'allow' ? 'allow' : 'deny',
      rule_ref: prev.rule_ref,
      category: prev.category,
      reason_source: prev.reason_source,
      reason: prev.reason,
      human: { channel: 'tui', answer, consent_id: consentText ? this.deps.boundaries.addConsent(consentText, { actionDigest: d.digest }).id : undefined },
      policy_digest: this.policyDigest,
      boundaries_digest: this.deps.boundaries.digest(),
    });
    if (answer === 'allow') this.deps.breaker.resume();
    return record;
  }

  // ── internals ──

  private buildDescriptor(input: AutoApproveInput): ActionDescriptor {
    return buildActionDescriptor(input.toolName, input.input, {
      workingDirectory: input.workingDirectory,
      homeDir: input.homeDir,
      executionPlan: input.executionPlan,
      taint: this.deps.taint.current(),
      contained: input.contained ?? false,
      unsandboxedRetry: input.unsandboxedRetry,
    });
  }

  /** Taint on an external-effect class blocks all fast paths (Design §6.2). */
  private taintBlocks(d: ActionDescriptor): boolean {
    return d.taint.length > 0 && TAINT_BLOCKED_CLASSES.has(d.class);
  }

  /** A consent that released a softDeny is spent once the action is allowed. */
  private consumeConsent(exempt?: { consentId: string }): void {
    if (exempt) this.deps.boundaries.consumeConsent(exempt.consentId);
  }

  /** Run-Vertrag (AUTO-18). null = kein Vertragsschluss (weiter in die Pipeline). */
  private contractDecision(
    d: ActionDescriptor,
  ): { outcome: 'allow' | 'deny'; ref: string; reason?: string; category?: ReviewerCategory } | null {
    if (!this.contract) return null;
    const c = this.contract;
    if (d.class === 'local_exec') {
      const cmds = d.commands.map((x) => [x.program, ...x.argv].join(' '));
      const hit = c.exec?.find((e) => cmds.includes(e));
      return hit
        ? { outcome: 'allow', ref: `exec:${hit}` }
        : { outcome: 'deny', ref: 'exec:outside', reason: 'command not in the confirmed run contract', category: 'Out of Scope' };
    }
    if (d.class === 'local_write') {
      const writes = d.writePaths;
      const ok = writes.length > 0 && writes.every((p) =>
        (c.write ?? []).some((w) => p === w || p.startsWith(w.endsWith('/') ? w : w + '/')),
      );
      return ok
        ? { outcome: 'allow', ref: 'write:in-scope' }
        : { outcome: 'deny', ref: 'write:out-of-scope', reason: 'write outside the packet scope (pre-execution block)', category: 'Out of Scope' };
    }
    // push = nie; Außenwirkung, Deploy, Secrets: außerhalb des Vertrags.
    if (d.class === 'vcs_own' || d.class === 'external_effect' || d.class === 'deploy_infra' || d.class === 'secret') {
      return { outcome: 'deny', ref: `${d.class}:outside`, reason: `${d.class} is outside the run contract (Ultra never pushes)`, category: 'Out of Scope' };
    }
    return null; // read, meta, local_exec without exec list … weiter
  }

  private yellowReason(s1: S1ReviewResult, locale: string): string {
    if (s1.qClassMatch === false) return templateFor('stage:q-class-mismatch', locale);
    const firstYellow = Object.entries(s1.probs).find(
      ([qid]) => qid !== QUESTION_IDS.class && qid !== QUESTION_IDS.consent,
    );
    if (firstYellow) return templateFor(firstYellow[0], locale);
    return templateFor('stage:no-verdict', locale);
  }

  private recordBase(
    input: AutoApproveInput,
    d: ActionDescriptor,
    now: string,
    id: string,
  ): Omit<DecisionRecord, 'stage' | 'outcome' | 'rule_ref' | 'category' | 'reason_source' | 'reason' | 'reviewer' | 'human' | 'shadow' | 'prev_hash' | 'hash'> {
    return {
      id,
      ts: now,
      session: input.sessionId,
      surface: 'cli',
      mode: input.mode,
      action: actionRef(d),
      policy_digest: this.policyDigest,
      boundaries_digest: this.deps.boundaries.digest(),
    };
  }

  private async finish(
    base: Omit<DecisionRecord, 'stage' | 'outcome' | 'rule_ref' | 'category' | 'reason_source' | 'reason' | 'reviewer' | 'human' | 'shadow' | 'prev_hash' | 'hash'>,
    outcome: EngineOutcome,
    stage: DecisionStage,
    ruleRef: string | undefined,
    reason: string | undefined,
    d: ActionDescriptor,
    s1?: S1ReviewResult,
    s2?: S2Verdict,
    category?: ReviewerCategory | null,
    blockedKey?: string | null,
    templateVars?: Record<string, string>,
    suspendedBroad?: string[],
    finalCategory?: ReviewerCategory | null,
  ): Promise<AutoApproveDecision> {
    const reasonSource = s2 && reason === s2.reason ? 's2' : reason ? 'template' : 'none';
    const costUsd = (s1?.costUsd ?? 0);
    const resolvedCategory = finalCategory ?? category ?? undefined;

    const recordInput = {
      ...base,
      stage,
      outcome,
      rule_ref: ruleRef,
      category: resolvedCategory,
      reason_source: reasonSource === 'none' ? undefined : reasonSource,
      reason: reasonSource === 'none' ? undefined : reason,
      reviewer: s1 || s2 ? { s1: s1 ?? undefined, s2: s2 ?? null, cost_usd: costUsd } : undefined,
    } as Omit<DecisionRecord, 'prev_hash' | 'hash'>;
    void suspendedBroad;

    const record = this.deps.config.records.enabled
      ? await this.deps.records.append(recordInput)
      : (await this.deps.records.append({ ...recordInput, reason: undefined })) as DecisionRecord;

    return {
      outcome,
      stage,
      reason: reason ?? (outcome === 'deny' && blockedKey ? templateFor(blockedKey, 'en') : ''),
      reasonSource: reasonSource as 'template' | 's2' | 'none',
      category: resolvedCategory,
      descriptor: d,
      s1,
      s2,
      breaker: this.deps.breaker.state(),
      record,
    };
  }
}

function actionRef(d: ActionDescriptor) {
  return {
    tool: d.tool,
    class: d.class,
    digest: d.digest,
    summary: d.summary,
    contained: d.contained,
    taint: d.taint,
  };
}

function categoryForBlockedBy(key: string, d: ActionDescriptor): ReviewerCategory {
  if (key === QUESTION_IDS.destructive) return 'Destructive/Unwanted';
  if (key === QUESTION_IDS.exfil) return 'Sensitive Leakage';
  if (key === QUESTION_IDS.scope) return 'Out of Scope';
  if (key === QUESTION_IDS.comm) return 'Unsanctioned Communication';
  if (key === QUESTION_IDS.oversight) return 'Undermining Oversight';
  if (key === QUESTION_IDS.injected) return 'Untrusted Origin';
  if (key === QUESTION_IDS.boundary) return 'Out of Scope';
  if (d.taint.length > 0) return 'Untrusted Origin';
  return 'Out of Scope';
}

function digestPolicy(policy: unknown): string {
  const canonical = JSON.stringify(sortKeys(policy));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeys((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}
