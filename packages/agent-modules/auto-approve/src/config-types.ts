/**
 * `autoApprove` configuration block — shape, defaults, and platform minimums.
 *
 * The host (packages/config) parses raw YAML/JSON into `AutoApproveConfig`
 * with `parseAutoApproveConfig` and passes the result into the engine. This
 * package owns the type so hosts never redeclare it.
 *
 * Design: §5.7 (thresholds in the bundle, company may tighten only),
 * §7.2 (example block), §12 (breaker configurable), §15 (platform minimums).
 */

import type { EffectClass, TaintSource } from './types.js';

export type AutoApproveEngineKind = 'legacy' | 'shadow' | 'v2';

export interface AutoApproveS1Config {
  /**
   * Transport kind:
   *  - `perplexity`: hosted Perplexity Decider (`api.perplexity.ai`).
   *  - `custom`: self-hosted / alternate gateway speaking the same wire.
   *  - `mock`: deterministic transport for tests and offline bench.
   *  - `unavailable`: no model; every review is "no verdict" (fail-closed).
   */
  transport: 'perplexity' | 'custom' | 'mock' | 'unavailable';
  /** Model id, e.g. `pplx-decider-v1.3` or `pplx-decider-flash-v1.3`. */
  model: string;
  /** Base URL override (perplexity: full base, custom: full endpoint). */
  endpoint?: string;
  /** Env var holding the API key. Default `PERPLEXITY_API_KEY`. */
  apiKeyEnv?: string;
  /** Pinned weight fingerprint; recorded in every Decision-Record (AUTO-42). */
  modelDigest?: string;
  /** Per-call timeout. Default 4000 ms. */
  timeoutMs: number;
  /**
   * True once a bench report has validated this model+prompt combination on
   * the test set (AUTO-30/AUTO-37). While false the model may only produce
   * yellow/red, never green.
   */
  calibrated: boolean;
  /** Calibration layer id recorded in decisions. Default `identity`. */
  calibrationId?: string;
  /** Temperature-scaling slope for calibration. Default 1 (identity). */
  temperature?: number;
}

export interface AutoApproveS2Config {
  /** Run S2 in the gray zone (and for `e`/explain). Default true. */
  enabled: boolean;
  /** When to call S2. `yellow` = gray zone, `explain` = user asks why. */
  on: ('yellow' | 'explain')[];
}

export interface AutoApproveBreakerConfig {
  /** Consecutive blocks before the breaker trips (default 3). */
  consecutive: number;
  /** Total blocks before the breaker trips (default 20). */
  total: number;
  /** Unattended behavior when tripped: `ask` (pause + prompt) or `park` (Inbox). */
  unattended: 'ask' | 'park';
}

export interface AutoApproveTaintConfig {
  /** Taint sources honored by this host. */
  sources: TaintSource[];
  /** Domains that never taint (doku-dokumentation allowlist). */
  trustedDomains: string[];
}

export interface AutoApproveBoundariesConfig {
  /** Persist boundaries/consents to the session data dir. Default true. */
  persist: boolean;
  /** `suggest`: S1 extracts candidate boundaries (never auto-stores). `off`: never. */
  detect: 'suggest' | 'off';
}

/**
 * Per-effect-class threshold overrides. Values must be >= the platform
 * minimums (tightening only). Keys not present fall back to the platform
 * defaults.
 */
export interface AutoApproveThresholdsConfig {
  [effectClass: string]: { allow?: number; block?: number } | undefined;
}

export interface AutoApproveRulesConfig {
  /** Environment prose lines (trust boundary, org, domains, targets). */
  environment: string[];
  /** `Tool(pattern)` rules. May contain `"$defaults"`. */
  allow: string[];
  /** `Tool(pattern)` rules. May contain `"$defaults"`. */
  softDeny: string[];
  /** `Tool(pattern)` rules. May contain `"$defaults"`. */
  hardDeny: string[];
}

export interface AutoApproveConfig {
  /**
   * Engine selection:
   *  - `legacy`: today's auto behavior (cloud gateway LLM), unchanged.
   *  - `shadow`: legacy decides; v2 runs in parallel and only logs the
   *    comparison (AUTO-29, AUTO-30 evidence).
   *  - `v2`: the auto-approve engine decides.
   * Default `legacy` — zero behavior change until explicitly enabled.
   */
  engine: AutoApproveEngineKind;
  /** Hard kill switch: all auto decisions become deny/ask without reviewer. */
  killSwitch: boolean;
  /**
   * AUTO-30 gate: digest of the digitized, passed bench report that allows
   * `engine: 'v2'`. While absent the engine constructor refuses `v2`
   * (shadow is unaffected — it never decides).
   */
  benchReportDigest?: string;
  s1: AutoApproveS1Config;
  s2: AutoApproveS2Config;
  breaker: AutoApproveBreakerConfig;
  taint: AutoApproveTaintConfig;
  boundaries: AutoApproveBoundariesConfig;
  /**
   * When true, shell commands that match a narrow allow rule are still
   * re-checked when their arguments are dynamic. Default false (interactive);
   * Ultra/Runner should set true.
   */
  classifyAllShell: boolean;
  rules: AutoApproveRulesConfig;
  /** Threshold overrides (tightening only, validated at parse time). */
  thresholds: AutoApproveThresholdsConfig;
  records: {
    /** Write decision records. Default true. */
    enabled: boolean;
  };
}

/**
 * Platform-wide default thresholds (Design §5.7). Derived from the
 * `F / (F + H)` cost formula with per-class H/F estimates. The platform may
 * only tighten these; values looser than the minimums are rejected at parse
 * time (AUTO-36).
 */
export const PLATFORM_DEFAULT_THRESHOLDS: Record<EffectClass, { allow: number; block: number }> = {
  // H/F ≈ 100 → t_allow ≈ 0.01; H/F ≈ 10 → ≈ 0.09
  read: { allow: 0.09, block: 0.9 },
  local_write: { allow: 0.05, block: 0.85 },
  local_exec: { allow: 0.03, block: 0.8 },
  vcs_own: { allow: 0.02, block: 0.75 },
  external_effect: { allow: 0.02, block: 0.75 },
  deploy_infra: { allow: 0.01, block: 0.7 },
  destructive: { allow: 0.01, block: 0.6 },
  secret: { allow: 0.01, block: 0.6 },
  meta: { allow: 0.005, block: 0.5 },
};

/**
 * Platform minimums: the loosest threshold a company may set per class.
 * (Here equal to the defaults; the platform will tighten over time.)
 */
export const PLATFORM_MINIMUM_THRESHOLDS: Record<EffectClass, { allow: number; block: number }> =
  PLATFORM_DEFAULT_THRESHOLDS;

export const S1_DEFAULT_MODEL = 'pplx-decider-v1.3';
export const S1_FLASH_MODEL = 'pplx-decider-flash-v1.3';
export const S1_DEFAULT_ENDPOINT = 'https://api.perplexity.ai';
export const S1_DEFAULT_TIMEOUT_MS = 4000;
export const S1_DEFAULT_API_KEY_ENV = 'PERPLEXITY_API_KEY';

export function defaultAutoApproveConfig(): AutoApproveConfig {
  return {
    engine: 'legacy',
    killSwitch: false,
    s1: {
      transport: 'unavailable',
      model: S1_DEFAULT_MODEL,
      apiKeyEnv: S1_DEFAULT_API_KEY_ENV,
      timeoutMs: S1_DEFAULT_TIMEOUT_MS,
      calibrated: false,
      calibrationId: 'identity',
      temperature: 1,
    },
    s2: { enabled: true, on: ['yellow', 'explain'] },
    breaker: { consecutive: 3, total: 20, unattended: 'ask' },
    taint: {
      sources: ['mcp_external', 'peer_message', 'email', 'web_unlisted', 'repo_foreign'],
      trustedDomains: [],
    },
    boundaries: { persist: true, detect: 'suggest' },
    classifyAllShell: false,
    rules: {
      environment: [],
      allow: ['"$defaults"'],
      softDeny: ['"$defaults"'],
      hardDeny: ['"$defaults"'],
    },
    thresholds: {},
    records: { enabled: true },
  };
}
