/**
 * Bridge between the v1 permission facade and the `@alran/auto-approve`
 * engine (Design v0.2, Stufe 0–1).
 *
 * Routing is controlled by `autoApprove.engine` in the config:
 *
 *  - `legacy` (default): the bridge is not used at all — the facade keeps
 *    calling the cloud gateway classifier, zero behavior change.
 *  - `shadow`: the facade still decides via the legacy path; the engine
 *    runs in parallel on the same action and its verdict is only logged
 *    (`permission.auto-approve.shadow`). Decision records are written,
 *    which feeds the calibration/gold data of the shadow phase (§14.2).
 *    The bridge never throws and never influences the outcome.
 *  - `v2`: the engine decides. A construction failure (e.g. `v2` without a
 *    bench report digest, AUTO-30) or a review failure degrades to
 *    `unavailable`, and the facade maps that to an ask — fail-closed,
 *    never allow (AUTO-07).
 *
 * The deterministic v1 layer (rules, invariants, sandbox rewrites) stays
 * untouched: the bridge only replaces the LLM layer of the `auto`
 * ("on-request-llm") path.
 */
import { homedir } from 'node:os';

import {
  AutoApproveEngine,
  CloudGatewayS2Reviewer,
  CustomDeciderTransport,
  DisabledS2Reviewer,
  FileBoundaryStore,
  FileDecisionRecordStore,
  MemoryBreaker,
  MemoryTaintRegistry,
  PerplexityDeciderTransport,
  S1DeciderReviewer,
  UnavailableDeciderTransport,
  defaultAutoApproveConfig,
  resolveThresholds,
  PLATFORM_DEFAULT_THRESHOLDS,
  type AutoApproveConfig,
  type AutoApproveDecision,
  type AutoApproveInput,
  type AutoApproveS1Config,
  type Lang,
  type ThresholdPolicy,
} from '@alran/auto-approve';
import type { AgentMessageProtocol } from '@alran/agent-core/protocol/agent-message';
import type { CloudGatewayClient } from '@alran/permission';

import type { LocalRuntimeConfig } from '../config/types.js';
import { logger } from '../common/logger.js';

export interface AutoApproveBridgeDeps {
  configGetter: () => LocalRuntimeConfig;
  cloudGateway: CloudGatewayClient;
}

export interface AutoApproveEvaluateInput {
  sessionId?: string;
  toolName: string;
  input: Record<string, unknown>;
  workingDirectory: string;
  /** Wire permission mode in effect for this check. */
  mode: string;
  /** Human-typed messages only (reasoning-blind, Design §5.1). */
  latestUserMessages?: AgentMessageProtocol[];
  locale?: Lang;
  /** Local CLI/TUI is interactive; headless surfaces pass false. */
  interactive?: boolean;
}

export type AutoApproveBridgeOutcome =
  | { kind: 'decision'; decision: AutoApproveDecision }
  | { kind: 'unavailable'; reason: string };

/**
 * One bridge per facade instance. Engines are cached per session; a new
 * config object from the live `configGetter` view invalidates the cache so
 * a policy change takes effect from the next action (Design §5.4).
 */
export class AutoApproveBridge {
  private readonly engines = new Map<string, AutoApproveEngine>();
  private configRef: unknown;

  constructor(private readonly deps: AutoApproveBridgeDeps) {}

  /** `legacy` (default) | `shadow` | `v2`. Never throws. */
  engineKind(): string {
    try {
      return this.deps.configGetter().autoApprove?.engine ?? 'legacy';
    } catch {
      return 'legacy';
    }
  }

  /**
   * Run the engine for one action. Never throws: every failure degrades to
   * `unavailable` so the caller can fail closed (ask) or ignore (shadow).
   */
  async evaluate(input: AutoApproveEvaluateInput): Promise<AutoApproveBridgeOutcome> {
    let engine: AutoApproveEngine;
    try {
      engine = this.engineFor(input.sessionId);
    } catch (err) {
      logger.warn(
        {
          ...(input.sessionId ? { session_id: input.sessionId } : {}),
          tool_name: input.toolName,
          error: err instanceof Error ? err.message : String(err),
        },
        'permission.auto-approve.engine-construction-failed',
      );
      return { kind: 'unavailable', reason: String(err) };
    }
    try {
      const decision = await engine.decide(this.toEngineInput(input));
      return { kind: 'decision', decision };
    } catch (err) {
      logger.warn(
        {
          ...(input.sessionId ? { session_id: input.sessionId } : {}),
          tool_name: input.toolName,
          error: err instanceof Error ? err.message : String(err),
        },
        'permission.auto-approve.evaluate-error',
      );
      return { kind: 'unavailable', reason: String(err) };
    }
  }

  // ── internals ──────────────────────────────────────────────────────────

  private config(): AutoApproveConfig {
    return this.deps.configGetter().autoApprove ?? defaultAutoApproveConfig();
  }

  private engineFor(sessionId: string | undefined): AutoApproveEngine {
    const root = this.deps.configGetter();
    if (root !== this.configRef) {
      // New config object: rules/thresholds/S1 may have changed, rebuild.
      this.engines.clear();
      this.configRef = root;
    }
    const key = sessionId ?? 'default';
    const cached = this.engines.get(key);
    if (cached) return cached;

    const cfg = this.config();
    const thresholds = resolveThresholds(PLATFORM_DEFAULT_THRESHOLDS, cfg.thresholds);
    const engine = new AutoApproveEngine(
      {
        config: cfg,
        s1: this.buildS1(cfg.s1, thresholds),
        s2:
          cfg.s2.enabled === false
            ? new DisabledS2Reviewer()
            : new CloudGatewayS2Reviewer(this.deps.cloudGateway, homedir()),
        records: new FileDecisionRecordStore(root.dataDir),
        taint: new MemoryTaintRegistry(),
        boundaries: new FileBoundaryStore(root.dataDir, key, cfg.boundaries.persist !== false),
        breaker: new MemoryBreaker(cfg.breaker),
      },
      {
        // AUTO-30: `v2` without a digitized bench report digest throws here;
        // `evaluate()` maps that to `unavailable` → the facade asks.
        benchReportDigest: cfg.benchReportDigest,
      },
    );
    this.engines.set(key, engine);
    return engine;
  }

  private buildS1(s1: AutoApproveS1Config, thresholds: ThresholdPolicy): S1DeciderReviewer {
    const transport =
      s1.transport === 'perplexity'
        ? new PerplexityDeciderTransport({
            model: s1.model,
            endpoint: s1.endpoint,
            apiKeyEnv: s1.apiKeyEnv,
            timeoutMs: s1.timeoutMs,
          })
        : s1.transport === 'custom'
          ? new CustomDeciderTransport({
              model: s1.model,
              endpoint: s1.endpoint,
              apiKeyEnv: s1.apiKeyEnv,
              timeoutMs: s1.timeoutMs,
            })
          : // 'mock' is not expressible in user config; 'unavailable' is the
            // fail-closed no-model transport.
            new UnavailableDeciderTransport(s1.model);
    return new S1DeciderReviewer({
      transport,
      modelDigest: s1.modelDigest,
      calibrated: s1.calibrated === true,
      calibrationId: s1.calibrationId,
      thresholds,
    });
  }

  private toEngineInput(input: AutoApproveEvaluateInput): AutoApproveInput {
    const root = this.deps.configGetter();
    const cfg = this.config();
    return {
      toolName: input.toolName,
      input: input.input,
      workingDirectory: input.workingDirectory,
      homeDir: homedir(),
      dataDir: root.dataDir,
      sessionId: input.sessionId ?? 'default',
      mode: input.mode,
      humanMessages: this.humanMessages(input.latestUserMessages),
      environment: cfg.rules.environment ?? [],
      locale: input.locale ?? 'de',
      interactive: input.interactive ?? true,
    };
  }

  /**
   * Human-typed messages only. Assistant text, tool results and runtime-
   * authored content are excluded — the reasoning-blind invariant
   * (Design §5.1, AUTO-05/AUTO-39).
   */
  private humanMessages(latest: AgentMessageProtocol[] | undefined): string[] {
    const out: string[] = [];
    for (const m of latest ?? []) {
      if (m.role !== 'user') continue;
      if (m.msg_content_source === 'system_error') continue;
      if (typeof m.msg_content === 'string' && m.msg_content.trim() !== '') {
        out.push(m.msg_content);
      }
    }
    return out.slice(-8);
  }
}
