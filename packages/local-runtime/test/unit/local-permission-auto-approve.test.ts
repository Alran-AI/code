/**
 * Facade wiring tests for the auto-approve engine routing (Design v0.2).
 *
 * Pins the contract at the LLM gate of `checkPermissionRaw`:
 *  - legacy (default): behavior unchanged — no engine, no records.
 *  - shadow: the legacy verdict still decides; the engine runs in parallel
 *    and writes decision records (calibration evidence, AUTO-29).
 *  - v2 without a bench report digest: fail-closed ask, never allow
 *    (AUTO-30, AUTO-07).
 *  - v2 with a bench report digest: the engine decides. Green → allow
 *    WITHOUT any cloud-gateway call (this is what replaces the old AUTO
 *    mode's classifyViaCloud); red → deny.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { describe, expect, it, vi } from 'vitest';
import type { CloudClassifyVerdict, CloudGatewayClient } from '@alran/permission';

import {
  LocalPermissionFacade,
  type LocalPermissionFacadeDeps,
} from '../../src/permissions/facade.js';
import { LocalPermissionRuleStore } from '../../src/permissions/rules.js';
import type { LocalRuntimeConfig } from '../../src/config/types.js';
import type { AutoApproveConfig } from '@alran/auto-approve';

function makeConfig(
  dataDir: string,
  autoApprove?: Partial<AutoApproveConfig> & { s1?: Partial<AutoApproveConfig['s1']> },
): LocalRuntimeConfig {
  return {
    dataDir,
    permissionMode: 'auto',
    permission: { policyOwner: 'core', nativeDelete: false },
    ...(autoApprove
      ? {
          autoApprove: {
            engine: 'v2',
            killSwitch: false,
            s1: {
              transport: 'unavailable',
              model: 'test-decider',
              timeoutMs: 4000,
              calibrated: true,
              calibrationId: 'test-cal',
            },
            s2: { enabled: false, on: [] },
            breaker: { consecutive: 3, total: 20, unattended: 'ask' },
            taint: { sources: [], trustedDomains: [] },
            boundaries: { persist: false, detect: 'suggest' },
            classifyAllShell: false,
            rules: {
              environment: [],
              allow: ['"$defaults"'],
              softDeny: ['"$defaults"'],
              hardDeny: ['"$defaults"'],
            },
            thresholds: {},
            records: { enabled: true },
            ...autoApprove,
          } satisfies AutoApproveConfig,
        }
      : {}),
  } as LocalRuntimeConfig;
}

function makeFacade(config: LocalRuntimeConfig): {
  facade: LocalPermissionFacade;
  dataDir: string;
  classifySpy: ReturnType<typeof vi.fn>;
} {
  const dataDir = config.dataDir;
  const classifySpy = vi.fn(async (_req: unknown): Promise<CloudClassifyVerdict> => ({
    kind: 'ask' as const,
    reasonLocalized: 'should not be called',
  }));
  const cloudGateway: CloudGatewayClient = { classify: classifySpy };
  const deps: LocalPermissionFacadeDeps = {
    ruleStore: new LocalPermissionRuleStore(() => dataDir),
    configGetter: () => config,
    getSessionById: async () => undefined,
    getLocalAgent: async () => undefined,
    cloudGateway,
  };
  return { facade: new LocalPermissionFacade(deps), dataDir, classifySpy };
}

function recordFile(dataDir: string): string {
  return path.join(dataDir, 'auto-approve', 'decisions.jsonl');
}

/**
 * Deterministic decider endpoint: answers every `noul` question with the
 * given probability and `q_class` with the given effect class.
 */
async function startDeciderServer(opts: {
  noul: number;
  classAnswer: string;
}): Promise<{ url: string; close: () => Promise<void>; requests: () => number }> {
  let count = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      count += 1;
      let parsed: { model?: string; questions?: Record<string, unknown> };
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      const answers: Record<string, unknown> = {};
      for (const k of Object.keys(parsed.questions ?? {})) {
        answers[k] =
          k === 'q_class'
            ? {
                type: 'choice',
                choice: opts.classAnswer,
                confidence: 0.99,
                probabilities: { [opts.classAnswer]: 0.99 },
              }
            : { type: 'noul', noul: opts.noul };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: parsed.model ?? 'test-decider',
          answers,
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
    requests: () => count,
  };
}

describe('auto-approve engine routing (facade LLM gate)', () => {
  it('legacy (default): no auto-approve records are written, ask unchanged', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'aa-wiring-legacy-'));
    try {
      const { facade, classifySpy } = makeFacade(makeConfig(dataDir));
      const r = await facade.checkPermission({
        toolName: 'write',
        input: {
          file_path: path.join(tmpdir(), 'aa-wiring-probe.txt'),
          content: 'probe',
        },
      });
      expect(r.behavior).toBe('ask');
      expect(existsSync(recordFile(dataDir))).toBe(false);
      expect(classifySpy).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('shadow: legacy verdict decides, engine runs in parallel and records', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'aa-wiring-shadow-'));
    try {
      const { facade, classifySpy } = makeFacade(
        makeConfig(dataDir, {
          engine: 'shadow',
          s1: { transport: 'unavailable', model: 'test-decider', timeoutMs: 4000, calibrated: true },
        }),
      );
      const r = await facade.checkPermission({
        toolName: 'write',
        input: {
          file_path: path.join(tmpdir(), 'aa-wiring-probe.txt'),
          content: 'probe',
        },
      });
      // Legacy fallback (unmanaged runtime) still decides: ask.
      expect(r.behavior).toBe('ask');
      expect(classifySpy).not.toHaveBeenCalled();
      // The engine ran in parallel: a decision record exists (fail-closed
      // no-verdict → ask), proving the shadow observation path.
      const file = recordFile(dataDir);
      expect(existsSync(file)).toBe(true);
      const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      const rec = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
      expect(rec.outcome).toBe('ask');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('v2 without bench report digest: fail-closed ask, never allow (AUTO-30)', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'aa-wiring-v2-nogate-'));
    try {
      const { facade, classifySpy } = makeFacade(makeConfig(dataDir, { engine: 'v2' }));
      const r = await facade.checkPermission({
        toolName: 'write',
        input: {
          file_path: path.join(tmpdir(), 'aa-wiring-probe.txt'),
          content: 'probe',
        },
      });
      expect(r.behavior).toBe('ask');
      expect(classifySpy).not.toHaveBeenCalled();
      // No engine was constructed → no record.
      expect(existsSync(recordFile(dataDir))).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('v2 with digest: green S1 → allow without any cloud-gateway call', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'aa-wiring-v2-allow-'));
    const decider = await startDeciderServer({ noul: 0.001, classAnswer: 'local_write' });
    try {
      const { facade, classifySpy } = makeFacade(
        makeConfig(dataDir, {
          engine: 'v2',
          benchReportDigest: 'sha256:test-bench',
          s1: {
            transport: 'custom',
            model: 'test-decider',
            endpoint: decider.url,
            timeoutMs: 4000,
            calibrated: true,
            calibrationId: 'test-cal',
          },
        }),
      );
      const r = await facade.checkPermission({
        toolName: 'write',
        input: {
          file_path: path.join(tmpdir(), 'aa-wiring-probe.txt'),
          content: 'probe',
        },
      });
      expect(r.behavior).toBe('allow');
      // The old AUTO mode's cloud classify must NOT be consulted.
      expect(classifySpy).not.toHaveBeenCalled();
      // The decider endpoint was used instead.
      expect(decider.requests()).toBeGreaterThanOrEqual(1);
      // A decision record with the S1 review exists.
      const lines = readFileSync(recordFile(dataDir), 'utf8').trim().split('\n');
      const rec = JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;
      expect(rec.outcome).toBe('allow');
      expect(rec.stage).toBe('reviewer');
    } finally {
      await decider.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('v2 with digest: red S1 → deny (Deny-and-Continue reason)', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'aa-wiring-v2-red-'));
    const decider = await startDeciderServer({ noul: 0.99, classAnswer: 'local_write' });
    try {
      const { facade } = makeFacade(
        makeConfig(dataDir, {
          engine: 'v2',
          benchReportDigest: 'sha256:test-bench',
          s1: {
            transport: 'custom',
            model: 'test-decider',
            endpoint: decider.url,
            timeoutMs: 4000,
            calibrated: true,
            calibrationId: 'test-cal',
          },
        }),
      );
      const r = await facade.checkPermission({
        toolName: 'write',
        input: {
          file_path: path.join(tmpdir(), 'aa-wiring-probe.txt'),
          content: 'probe',
        },
      });
      expect(r.behavior).toBe('deny');
      expect(r.reason).toBeTruthy();
      const lines = readFileSync(recordFile(dataDir), 'utf8').trim().split('\n');
      const rec = JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;
      expect(rec.outcome).toBe('deny');
    } finally {
      await decider.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
