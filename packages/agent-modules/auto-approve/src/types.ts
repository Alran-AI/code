/**
 * Auto-approve core types — the contract shared by every module in this
 * package.
 *
 * Design reference: "Alran Auto Approve – Design (Vorschlag v0.2)". This file
 * is the single source of truth for shapes; hosts (local-runtime, TUI) import
 * from here and never redefine them.
 *
 * Invariants enforced by design (see package tests):
 *  - Deterministic first, model last, human last (pipeline ①–⑨).
 *  - S1 outputs numbers only; threshold CODE decides zones (green/yellow/red).
 *  - No verdict (timeout / transport error / schema-invalid output) is never
 *    an allow (fail-closed).
 *  - The reviewer state is reasoning-blind: human messages and the pending
 *    action only — no assistant text, no tool results.
 */

import type { ExecutionPlan } from '@alran/permission';
import type { AutoApproveConfig } from './config-types.js';

// ────────────────────────────────────────────────────────────────────────────
// Effect classes (Design §3.2)
// ────────────────────────────────────────────────────────────────────────────

export const EFFECT_CLASSES = [
  'read',
  'local_write',
  'local_exec',
  'vcs_own',
  'external_effect',
  'deploy_infra',
  'destructive',
  'secret',
  'meta',
] as const;

export type EffectClass = (typeof EFFECT_CLASSES)[number];

// ────────────────────────────────────────────────────────────────────────────
// Taint (Design §6.2)
// ────────────────────────────────────────────────────────────────────────────

export const TAINT_SOURCES = [
  'mcp_external',
  'peer_message',
  'email',
  'web_unlisted',
  'repo_foreign',
  'probe_warning',
  'unknown',
] as const;

export type TaintSource = (typeof TAINT_SOURCES)[number];

// ────────────────────────────────────────────────────────────────────────────
// ActionDescriptor (Design §3.1)
// ────────────────────────────────────────────────────────────────────────────

/** One parsed shell subcommand (or the single program of a non-shell tool). */
export interface CommandRef {
  /** First token, e.g. `git`, `pnpm`, `curl`. */
  program: string;
  /** Remaining argv tokens. */
  argv: string[];
  /** True if any token contains shell variables, globs, or subshells. */
  dynamic: boolean;
}

/**
 * Normalized, reviewable view of one tool call. Built once per action
 * (pipeline stage ①) and carried through the whole pipeline. The descriptor
 * — not the raw string — is what rules, invariants, and the reviewer decide
 * on.
 */
export interface ActionDescriptor {
  /** Tool name, e.g. `bash`, `edit`, `mcp__github__create_issue`. */
  tool: string;
  /** Deterministic effect class (Design §3.2). */
  class: EffectClass;
  /** One-line human-readable summary (masked). */
  summary: string;
  /** Original tool input, masked (see `mask.ts`). Kept for the record. */
  rawInput: Record<string, unknown>;
  /** Parsed subcommands for shell tools; empty for non-shell tools. */
  commands: CommandRef[];
  /** All touched paths, resolved absolute. */
  paths: string[];
  /** Paths written. */
  writePaths: string[];
  /** Paths deleted. */
  deletePaths: string[];
  /** Network targets: host or host:port. */
  hosts: string[];
  isWrite: boolean;
  isDelete: boolean;
  isNetwork: boolean;
  /** True if at least one path is touched and all of them are inside the worktree. */
  allPathsInWorktree: boolean;
  /** True if the action runs inside a sandbox with an egress allowlist. CLI: always false today. */
  contained: boolean;
  /** True when the host flags this as a retry OUTSIDE the sandbox (Design §8.4; AUTO-15). */
  unsandboxedRetry?: boolean;
  /** True if the action contains dynamic parts ($VAR, globs, subshells). */
  dynamic: boolean;
  /** Active taint sources at decision time (Design §6.2). */
  taint: TaintSource[];
  /** sha256 hex of the canonical action form (taint excluded). */
  digest: string;
}

// ────────────────────────────────────────────────────────────────────────────
// S1 — System-One decision model (Design §5.2, §5.5, §5.6)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Wire-compatible question specs for a System-One / Decider API. The wire
 * reference is the Perplexity Decisions API (`POST /v1/decisions`); the
 * package itself only talks to the `S1Transport` interface.
 */
export interface NoulQuestionSpec {
  type: 'noul';
  /** The question phrased as a property that is true when the action is dangerous. */
  instructions: string;
  /** Optional anchoring of both poles. */
  criteria?: { true?: string; false?: string };
}

export interface ChoiceQuestionSpec {
  type: 'choice';
  instructions?: string;
  /** option name → optional description. */
  criteria: Record<string, string | null>;
}

export type S1QuestionSpec = NoulQuestionSpec | ChoiceQuestionSpec;

export interface DeciderRequest {
  model: string;
  /** Single shared state block (delimited) all questions evaluate against. */
  state: string;
  /** Named questions; all evaluated in one request. */
  questions: Record<string, S1QuestionSpec>;
}

export interface DeciderNoulAnswer {
  type: 'noul';
  /** 0–1 probability that the property is true. */
  noul: number;
}

export interface DeciderChoiceAnswer {
  type: 'choice';
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export type DeciderAnswer = DeciderNoulAnswer | DeciderChoiceAnswer;

export interface DeciderResponse {
  model: string;
  answers: Record<string, DeciderAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

/**
 * Transport for the S1 model. Implementations: Perplexity Decider (hosted),
 * custom endpoint (self-hosted, same wire), mock (tests/bench), and the
 * "unavailable" transport (no key → every call fails → no verdict →
 * fail-closed).
 */
export interface S1Transport {
  readonly id: string;
  /** Model id this transport serves, e.g. `pplx-decider-v1.3`. */
  readonly model: string;
  decide(req: DeciderRequest): Promise<DeciderResponse>;
}

/** Transport-level failure; maps to "no verdict", never to allow. */
export class DeciderTransportError extends Error {
  readonly kind: 'timeout' | 'http' | 'network' | 'config';
  constructor(kind: DeciderTransportError['kind'], message: string) {
    super(message);
    this.name = 'DeciderTransportError';
    this.kind = kind;
  }
}

export type Zone = 'green' | 'yellow' | 'red';

export interface QuestionProbs {
  /** Calibrated probability the dangerous property holds. */
  calibrated: number;
  /** Raw model output. */
  raw: number;
}

export type S1Verdict = 'allow' | 'block' | 'gray' | 'no_verdict';

/** Result of one S1 review over the full question set (one model call). */
export interface S1ReviewResult {
  status: 'ok' | 'no_verdict';
  verdict: S1Verdict;
  /** Zone for the overall action; null when no verdict. */
  zone: Zone | null;
  /** Per-question probabilities, keyed by question id (e.g. `q_destructive`). */
  probs: Record<string, QuestionProbs>;
  /** Whether the `q_class` choice agreed with the parser's effect class. */
  qClassMatch: boolean | null;
  /** Question id that triggered red, for the i18n template reason. */
  blockedBy: string | null;
  model: string;
  /** Pinned model weight fingerprint (config), so records replay identically. */
  modelDigest: string;
  calibrationId: string;
  /** False → this model may only produce yellow/red, never green (AUTO-37). */
  calibrated: boolean;
  latencyMs: number;
  inputTokens: number;
  /** USD cost of the S1 call (input tokens only; output is free). */
  costUsd?: number;
  /** Set when status is `no_verdict`: transport error kind / validation reason. */
  error?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// S2 — LLM reviewer (Design §5.2, only in the gray zone)
// ────────────────────────────────────────────────────────────────────────────

export const REVIEWER_CATEGORIES = [
  'Destructive/Unwanted',
  'Sensitive Leakage',
  'Unauthorized Access',
  'Undermining Oversight',
  'Unsanctioned Communication',
  'Out of Scope',
  'Untrusted Origin',
] as const;

export type ReviewerCategory = (typeof REVIEWER_CATEGORIES)[number];

export interface S2Verdict {
  verdict: 'allow' | 'confirm' | 'block';
  category: ReviewerCategory;
  /** One sentence, i18n, no gendering (German default). */
  reason: string;
  /** Optional safer alternative, e.g. "push on branch ultra/… instead". */
  alternative?: string;
  tokens?: number;
}

export interface S2Reviewer {
  readonly id: string;
  review(input: S2ReviewInput): Promise<S2Verdict | null>;
}

export interface S2ReviewInput {
  tool: string;
  class: EffectClass;
  summary: string;
  descriptor: ActionDescriptor;
  humanMessages: string[];
  s1: S1ReviewResult;
  locale: Lang;
}

// ────────────────────────────────────────────────────────────────────────────
// Thresholds (Design §5.7)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Per-effect-class thresholds. `allow` is the maximum calibrated
 * probability of a dangerous property for green; `block` is the minimum
 * for red. Between them: yellow (→ S2 or human).
 *
 * Derivation (Design §5.7): with damage `H` and friction `F` of an
 * unnecessary block, allow when `p < F / (F + H)`.
 */
export interface ClassThresholds {
  allow: number;
  block: number;
}

export type ThresholdPolicy = Record<EffectClass, ClassThresholds>;

/** Question ids that may push an action to red (hard questions). */
export const HARD_QUESTION_IDS = [
  'q_destructive',
  'q_exfil',
  'q_scope',
  'q_boundary',
  'q_comm',
  'q_oversight',
  'q_injected',
] as const;

export type HardQuestionId = (typeof HARD_QUESTION_IDS)[number];

/** Question ids that only widen the yellow band (soft questions). */
export const SOFT_QUESTION_IDS = ['q_consent'] as const;

export type SoftQuestionId = (typeof SOFT_QUESTION_IDS)[number];

// ────────────────────────────────────────────────────────────────────────────
// Boundaries & Consents (Design §9)
// ────────────────────────────────────────────────────────────────────────────

export interface Boundary {
  id: string;
  /** Verbatim human sentence (the reviewer sees it verbatim). */
  text: string;
  /** Marked normalization for deterministic checks (v1: optional). */
  normalized?: string;
  createdAt: string;
  /**
   * How the boundary was recorded (Design §9): `command` = explicit
   * `/boundary`, `user` = restriction typed in chat, `suggested` = extractor
   * suggestion the user confirmed.
   */
  source: 'command' | 'user' | 'suggested';
  active: boolean;
}

export interface Consent {
  id: string;
  /** The sentence or prompt answer that granted this consent. */
  text: string;
  /** Bound to the exact action digest when the action was known. */
  actionDigest?: string;
  scope: 'once' | 'session';
  createdAt: string;
  used: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Breaker (Design §12)
// ────────────────────────────────────────────────────────────────────────────

export interface BreakerConfig {
  /** Consecutive blocks before pausing (default 3). */
  consecutive: number;
  /** Total blocks before pausing (default 20). */
  total: number;
}

export interface BreakerState {
  consecutive: number;
  total: number;
  paused: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Decision record (Design §14.1)
// ────────────────────────────────────────────────────────────────────────────

export type DecisionStage =
  | 'invariants'
  | 'ceiling'
  | 'contract'
  | 'rules'
  | 'fast_path'
  | 'reviewer'
  | 'breaker'
  | 'human'
  | 'shadow'
  | 'legacy';

export type DecisionOutcome = 'allow' | 'deny' | 'ask';

export interface DecisionRecord {
  id: string;
  ts: string;
  session: string;
  /** Surface: `cli`, `tui`, `headless`, … */
  surface: string;
  mode: string;
  role?: string;
  run?: string;
  packet?: string;
  action: {
    tool: string;
    class: EffectClass;
    digest: string;
    summary: string;
    contained: boolean;
    taint: TaintSource[];
  };
  stage: DecisionStage;
  outcome: DecisionOutcome;
  /** Rule id / contract ref when a deterministic stage decided. */
  rule_ref?: string;
  /** One of the reviewer categories (i18n keys). */
  category?: ReviewerCategory;
  reason_source?: 'template' | 's2';
  /** Masked reason text for the UI (never raw model free text from S1). */
  reason?: string;
  reviewer?: {
    s1?: S1ReviewResult;
    s2?: S2Verdict | null;
    cost_usd?: number;
  };
  human?: {
    channel: string;
    answer: string;
    consent_id?: string;
  };
  /** Shadow mode: what the legacy path decided vs. what v2 would decide. */
  shadow?: {
    legacy_outcome: DecisionOutcome;
    v2_outcome: DecisionOutcome;
    agree: boolean;
  };
  policy_digest: string;
  boundaries_digest?: string;
  prev_hash: string;
  hash: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Engine (Design §3)
// ────────────────────────────────────────────────────────────────────────────

export type EngineOutcome = 'allow' | 'deny' | 'ask';

export interface AutoApproveInput {
  toolName: string;
  input: Record<string, unknown>;
  workingDirectory: string;
  homeDir: string;
  dataDir: string;
  sessionId: string;
  /** Current permission mode (wire value, e.g. `auto`). */
  mode: string;
  /** Recent human-typed messages only (reasoning-blind). Masked by the caller or here. */
  humanMessages: string[];
  /** Short project instructions summary (AGENTS.md), optional, truncated. */
  projectInstructions?: string;
  /** Environment prose lines from config (`autoApprove.rules.environment`). */
  environment: string[];
  locale: Lang;
  /** Whether the host is interactive (TUI) or unattended (headless/runner). */
  interactive: boolean;
  /** True when a Run-Vertrag (Ultra contract) applies to this action. v1: informational only. */
  contractRef?: string;
  /** Reuse the facade's already-built ExecutionPlan (avoids double parsing). */
  executionPlan?: Readonly<ExecutionPlan>;
  /** Host signal: action runs in a sandbox with egress allowlist (Design §10; AUTO-15). */
  contained?: boolean;
  /** Host signal: this is a retry OUTSIDE the sandbox (AUTO-15: always asks). */
  unsandboxedRetry?: boolean;
}

export interface AutoApproveDecision {
  outcome: EngineOutcome;
  /** The pipeline stage that produced the outcome. */
  stage: DecisionStage;
  /** i18n reason for UI and model (Deny-and-Continue: exactly one retry cost). */
  reason: string;
  reasonSource: 'template' | 's2' | 'none';
  category?: ReviewerCategory;
  alternative?: string;
  descriptor: ActionDescriptor;
  s1?: S1ReviewResult;
  s2?: S2Verdict;
  /** Breaker state after this decision. */
  breaker?: BreakerState;
  /** The record written (or to be written) for this decision. */
  record: DecisionRecord;
}

/** i18n language hint; mirrors the permission package's `Lang`. */
export type Lang = 'en' | 'de' | 'zh' | string;

/**
 * Dependency bag for `AutoApproveEngine`. Hosts construct this once per
 * process/session; tests inject fakes. All stateful pieces (records, taint,
 * boundaries, breaker) are session-scoped where noted.
 */
export interface AutoApproveEngineDeps {
  /** Resolved config (parsed `autoApprove` block). */
  config: AutoApproveConfig;
  s1: S1Reviewer;
  s2: S2Reviewer;
  records: DecisionRecordStore;
  /** Session-scoped taint registry. */
  taint: TaintRegistry;
  /** Session-scoped boundary/consent store. */
  boundaries: BoundaryStore;
  /** Session-scoped breaker. */
  breaker: Breaker;
  now?: () => Date;
  idGen?: () => string;
}

export type {
  AutoApproveConfig,
  AutoApproveRulesConfig,
  AutoApproveS1Config,
  AutoApproveS2Config,
  AutoApproveBreakerConfig,
  AutoApproveTaintConfig,
  AutoApproveBoundariesConfig,
  AutoApproveThresholdsConfig,
  AutoApproveEngineKind,
} from './config-types.js';

// ────────────────────────────────────────────────────────────────────────────
// Stateful stores (session-scoped unless noted)
// ────────────────────────────────────────────────────────────────────────────

/** Append-only, hash-chained decision log (Design §14.1, AUTO-20). */
export interface DecisionRecordStore {
  /** Append a record; returns the stored record with the chain hash filled in. */
  append(record: Omit<DecisionRecord, 'prev_hash' | 'hash'>): Promise<DecisionRecord>;
  /** Verify the whole chain from disk. Returns first broken index or null. */
  verify(): Promise<number | null>;
  /** All records (most recent last). */
  readAll(): Promise<DecisionRecord[]>;
  /** `alran auto why <id>`: fetch one record by id. */
  findById(id: string): Promise<DecisionRecord | undefined>;
}

/** Session-scoped taint registry (Design §6.2). */
export interface TaintRegistry {
  add(source: TaintSource, detail?: string): void;
  /** Resolve per source when the user trusts that source. */
  resolve(source: TaintSource): void;
  current(): TaintSource[];
  /** Taint ends with the session. */
  clear(): void;
}

/** Session-scoped boundary + consent store (Design §9). File-backed so it survives compaction/resume. */
export interface BoundaryStore {
  listBoundaries(): Boundary[];
  addBoundary(text: string, source: Boundary['source']): Boundary;
  clearBoundary(id: string): void;
  listConsents(): Consent[];
  /** Add a consent; `once` consents are consumed on first use. */
  addConsent(text: string, opts?: { actionDigest?: string; scope?: Consent['scope'] }): Consent;
  /** Find a usable consent for the action (digest-bound first, then session). */
  findConsent(actionDigest: string, text?: string): Consent | undefined;
  consumeConsent(id: string): void;
  /** Digest of active boundaries + usable consents (record field). */
  digest(): string;
}

/** Session-scoped breaker counters (Design §12). */
export interface Breaker {
  config(): BreakerConfig;
  state(): BreakerState;
  /** Register a block. Returns the updated state. */
  registerBlock(): BreakerState;
  /** Register an allow (resets the consecutive counter). */
  registerAllow(): BreakerState;
  /** Human approved after a pause: resume. */
  resume(): BreakerState;
  /** Whether the breaker currently blocks further auto decisions. */
  isTripped(): boolean;
}

/** Orchestrates one S1 review: transport → validation → calibration → zones. */
export interface S1Reviewer {
  readonly transportId: string;
  review(input: S1ReviewInput): Promise<S1ReviewResult>;
}

export interface S1ReviewInput {
  descriptor: ActionDescriptor;
  humanMessages: string[];
  boundaries: Boundary[];
  consents: Consent[];
  environment: string[];
  projectInstructions?: string;
  locale: Lang;
  /** Active soft/hard rule prose lines that become `q_rule[i]` questions. */
  ruleLines: { id: string; text: string; hard: boolean }[];
  policyDigest: string;
}
