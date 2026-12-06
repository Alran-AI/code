/**
 * Parser for the `autoApprove:` config block.
 *
 * The shape it produces is owned by `@alran/auto-approve`
 * (`AutoApproveConfig`, `defaultAutoApproveConfig`); this module only maps
 * the raw YAML/JSON block onto that type, leniently: unknown keys are
 * ignored, and any value that fails a type check falls back to the default.
 *
 * Key style: the design document (§7.2) uses snake_case for a few fields
 * (`soft_deny`, `trusted_domains`, …); the config type is camelCase. Both
 * spellings are accepted for those fields.
 *
 * AUTO-30 / AUTO-36 are enforced elsewhere (engine constructor clamps
 * thresholds to the platform minimums; `engine: 'v2'` requires a bench
 * report digest). This parser must never reject a config file on its own —
 * it degrades to safe defaults instead.
 */

import {
  defaultAutoApproveConfig,
  TAINT_SOURCES,
  type AutoApproveConfig,
  type AutoApproveEngineKind,
  type AutoApproveS1Config,
  type AutoApproveS2Config,
  type AutoApproveBreakerConfig,
  type AutoApproveTaintConfig,
  type AutoApproveBoundariesConfig,
  type AutoApproveRulesConfig,
  type AutoApproveThresholdsConfig,
  type TaintSource,
} from '@alran/auto-approve';

// ── small lenient helpers ──────────────────────────────────────────────────

function asBool(v: unknown, dflt: boolean): boolean {
  return typeof v === 'boolean' ? v : dflt;
}

function asString(v: unknown, dflt: string): string {
  return typeof v === 'string' && v.length > 0 ? v : dflt;
}

function asFinite01(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined;
}

function asInt(v: unknown, dflt: number, lo: number, hi: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return dflt;
  return Math.max(lo, Math.min(hi, Math.trunc(v)));
}

function asStringArray(v: unknown, dflt: string[]): string[] {
  if (!Array.isArray(v)) return dflt;
  return v.filter((x): x is string => typeof x === 'string');
}

/** First defined of the given keys (accepts both camel and snake spelling). */
function pick(obj: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

// ── sub-parsers ────────────────────────────────────────────────────────────

function parseEngine(v: unknown): AutoApproveEngineKind {
  return v === 'legacy' || v === 'shadow' || v === 'v2' ? v : 'legacy';
}

function parseS1(obj: unknown, dflt: AutoApproveS1Config): AutoApproveS1Config {
  if (!isObj(obj)) return { ...dflt };
  const transport =
    obj.transport === 'perplexity' ||
    obj.transport === 'custom' ||
    obj.transport === 'mock' ||
    obj.transport === 'unavailable'
      ? obj.transport
      : dflt.transport;
  return {
    transport,
    model: asString(obj.model, dflt.model),
    endpoint:
      typeof obj.endpoint === 'string' && obj.endpoint.length > 0
        ? obj.endpoint
        : dflt.endpoint,
    apiKeyEnv: asString(pick(obj, 'apiKeyEnv', 'api_key_env'), dflt.apiKeyEnv ?? ''),
    modelDigest: asString(pick(obj, 'modelDigest', 'model_digest'), dflt.modelDigest ?? ''),
    timeoutMs: asInt(pick(obj, 'timeoutMs', 'timeout_ms'), dflt.timeoutMs, 100, 60_000),
    calibrated: asBool(obj.calibrated, dflt.calibrated),
    calibrationId: asString(
      pick(obj, 'calibrationId', 'calibration_id'),
      dflt.calibrationId ?? 'identity',
    ),
    temperature:
      typeof pick(obj, 'temperature') === 'number'
        ? (pick(obj, 'temperature') as number)
        : dflt.temperature,
  };
}

function parseS2(obj: unknown, dflt: AutoApproveS2Config): AutoApproveS2Config {
  if (!isObj(obj)) return { ...dflt };
  const on = (Array.isArray(obj.on)
    ? obj.on.filter((x): x is 'yellow' | 'explain' => x === 'yellow' || x === 'explain')
    : dflt.on);
  return { enabled: asBool(obj.enabled, dflt.enabled), on };
}

function parseBreaker(obj: unknown, dflt: AutoApproveBreakerConfig): AutoApproveBreakerConfig {
  if (!isObj(obj)) return { ...dflt };
  return {
    consecutive: asInt(obj.consecutive, dflt.consecutive, 1, 1_000),
    total: asInt(obj.total, dflt.total, 1, 1_000_000),
    unattended: obj.unattended === 'ask' || obj.unattended === 'park' ? obj.unattended : dflt.unattended,
  };
}

function parseTaint(obj: unknown, dflt: AutoApproveTaintConfig): AutoApproveTaintConfig {
  if (!isObj(obj)) return { ...dflt };
  const sources = Array.isArray(obj.sources)
    ? (obj.sources.filter((s): s is TaintSource =>
        (TAINT_SOURCES as readonly string[]).includes(s as string),
      ) as TaintSource[])
    : dflt.sources;
  return {
    sources,
    trustedDomains: asStringArray(pick(obj, 'trustedDomains', 'trusted_domains'), dflt.trustedDomains),
  };
}

function parseBoundaries(
  obj: unknown,
  dflt: AutoApproveBoundariesConfig,
): AutoApproveBoundariesConfig {
  if (!isObj(obj)) return { ...dflt };
  return {
    persist: asBool(obj.persist, dflt.persist),
    detect: obj.detect === 'suggest' || obj.detect === 'off' ? obj.detect : dflt.detect,
  };
}

function parseRules(obj: unknown, dflt: AutoApproveRulesConfig): AutoApproveRulesConfig {
  if (!isObj(obj)) return { ...dflt };
  return {
    environment: asStringArray(obj.environment, dflt.environment),
    allow: asStringArray(obj.allow, dflt.allow),
    softDeny: asStringArray(pick(obj, 'softDeny', 'soft_deny'), dflt.softDeny),
    hardDeny: asStringArray(pick(obj, 'hardDeny', 'hard_deny'), dflt.hardDeny),
  };
}

function parseThresholds(obj: unknown): AutoApproveThresholdsConfig {
  if (!isObj(obj)) return {};
  const out: AutoApproveThresholdsConfig = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!isObj(v)) continue;
    const allow = asFinite01(v.allow);
    const block = asFinite01(v.block);
    if (allow === undefined && block === undefined) continue;
    out[k] = { allow, block };
  }
  return out;
}

// ── entry point ────────────────────────────────────────────────────────────

/**
 * Parse the `autoApprove:` block from raw config. Never throws; degrades to
 * `defaultAutoApproveConfig()` on any malformed input.
 */
export function parseAutoApproveConfig(raw: Record<string, unknown>): AutoApproveConfig {
  const base = defaultAutoApproveConfig();
  const aa = raw.autoApprove;
  if (!isObj(aa)) return base;
  return {
    ...base,
    engine: parseEngine(aa.engine),
    killSwitch: asBool(pick(aa, 'killSwitch', 'kill_switch'), base.killSwitch),
    benchReportDigest:
      typeof pick(aa, 'benchReportDigest', 'bench_report_digest') === 'string'
        ? (pick(aa, 'benchReportDigest', 'bench_report_digest') as string)
        : base.benchReportDigest,
    s1: parseS1(aa.s1, base.s1),
    s2: parseS2(aa.s2, base.s2),
    breaker: parseBreaker(aa.breaker, base.breaker),
    taint: parseTaint(aa.taint, base.taint),
    boundaries: parseBoundaries(aa.boundaries, base.boundaries),
    classifyAllShell: asBool(pick(aa, 'classifyAllShell', 'classify_all_shell'), base.classifyAllShell),
    // Design §7.2 places environment/allow/soft_deny/hard_deny directly under
    // `autoApprove`; `autoApprove.rules.*` is the nested equivalent. Both work.
    rules: parseRules(isObj(aa.rules) ? aa.rules : aa, base.rules),
    thresholds: parseThresholds(aa.thresholds),
    records: isObj(aa.records)
      ? { enabled: asBool(aa.records.enabled, base.records.enabled) }
      : { ...base.records },
  };
}
