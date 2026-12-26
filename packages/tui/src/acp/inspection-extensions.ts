/**
 * Read-only views a client needs that are not tied to an attached Session:
 * the model and Skill catalog, usage of any persisted Session and full-text
 * search. They let a client show these without reading the Session store.
 */
import * as acp from '@agentclientprotocol/sdk';

import { isTuiInternalSubagentSession } from '../runtime/delegation.js';
import type { TuiMessage } from '../runtime/stream-events.js';
import { buildTuiMessageParts } from '../runtime/stream-events.js';
import type { TuiAcpRuntime } from './runtime.js';

const SEARCH_MAX_SESSIONS = 500;
const SEARCH_BUDGET_MS = 8_000;
const SEARCH_MAX_HITS_PER_SESSION = 3;
const SNIPPET_RADIUS = 60;

export interface RegisterTuiAcpInspectionOptions {
  readonly app: acp.AgentApp;
  readonly runtime: TuiAcpRuntime;
  readonly assertAuthenticated: () => Promise<void>;
  readonly loadHistory: (sessionId: string, signal: AbortSignal) => Promise<TuiMessage[]>;
  readonly now?: () => number;
}

export function registerTuiAcpInspectionExtensions(options: RegisterTuiAcpInspectionOptions): void {
  const { app, runtime } = options;
  const now = options.now ?? Date.now;

  app.onRequest('alran/catalog/get', parseCatalog, async ({ params }) => {
    await options.assertAuthenticated();
    const [models, permissionMode, plan, skills, mcpServers] = await Promise.all([
      runtime.listModels().catch(() => []),
      runtime.getPermissionMode().catch(() => undefined),
      runtime.getPlanModeCapabilities().catch(() => ({ entryEnabled: false })),
      runtime.listSkills(undefined, undefined, params.cwd).catch(() => ({ skills: [] })),
      runtime.listMcpServers().catch(() => []),
    ]);
    return {
      models,
      permissionMode: permissionMode ?? null,
      planModeAvailable: plan.entryEnabled,
      skills: (skills.skills ?? []).map((skill) => ({
        name: skill.name,
        description: skill.displayDescription ?? skill.description ?? '',
        enabled: skill.enabled !== false,
      })),
      mcpServers: mcpServers.map((server) => ({ name: server.name, status: server.status ?? null })),
    };
  });

  app.onRequest('alran/catalog/select_model', parseSelectModel, async ({ params }) => {
    await options.assertAuthenticated();
    if (!(await runtime.selectModel(params))) {
      throw acp.RequestError.invalidParams(undefined, 'Runtime rejected the model selection.');
    }
    return {};
  });

  app.onRequest('alran/catalog/set_permission_mode', parsePermission, async ({ params }) => {
    await options.assertAuthenticated();
    return { permissionMode: await runtime.setPermissionMode(params.mode) };
  });

  app.onRequest('alran/session/usage', parseSession, async ({ params }) => {
    await options.assertAuthenticated();
    const [usage, context] = await Promise.all([
      runtime.getSessionUsage(params.sessionId),
      runtime.getContextSnapshot(params.sessionId).catch(() => undefined),
    ]);
    return {
      summary: usage.summary ?? null,
      rows: (usage.rows ?? []).map(({ rawJson: _rawJson, ...row }) => row),
      context: context?.contextUsage
        ? {
            used: context.contextUsage.usedTokens,
            size: context.contextUsage.contextWindowTokens,
          }
        : null,
    };
  });

  app.onRequest('alran/session/search', parseSearch, async ({ params, signal }) => {
    await options.assertAuthenticated();
    const needle = params.query.toLocaleLowerCase();
    const deadline = now() + SEARCH_BUDGET_MS;
    const results: Array<{
      sessionId: string;
      cwd: string;
      title: string;
      hits: Array<{ role: string; snippet: string; messageId?: string }>;
    }> = [];
    let scanned = 0;
    let truncated = false;
    let cursor: string | undefined;
    let stop = false;
    do {
      const page = await runtime.listSessionPage({
        includeArchived: true,
        ...(cursor ? { cursor } : {}),
      });
      for (const session of page.sessions) {
        if (isTuiInternalSubagentSession(session) || !session.workspaceDir) continue;
        stop = signal.aborted;
        if (stop) break;
        if (scanned >= SEARCH_MAX_SESSIONS || now() > deadline || results.length >= params.limit) {
          truncated = true;
          stop = true;
          break;
        }
        scanned += 1;
        const hits: Array<{ role: string; snippet: string; messageId?: string }> = [];
        for (const message of await options.loadHistory(session.sessionId, signal)) {
          if (message.role !== 'user' && message.role !== 'assistant') continue;
          const body = buildTuiMessageParts(message)
            .flatMap((part) => (part.type === 'text' ? [part.content] : []))
            .join('\n');
          const at = body.toLocaleLowerCase().indexOf(needle);
          if (at < 0) continue;
          const from = Math.max(0, at - SNIPPET_RADIUS);
          hits.push({
            role: message.role,
            snippet: `${from > 0 ? '…' : ''}${body.slice(from, at + needle.length + SNIPPET_RADIUS)}`,
            ...(message.id ? { messageId: message.id } : {}),
          });
          if (hits.length >= SEARCH_MAX_HITS_PER_SESSION) break;
        }
        const title = session.title ?? '';
        if (hits.length > 0 || title.toLocaleLowerCase().includes(needle)) {
          results.push({ sessionId: session.sessionId, cwd: session.workspaceDir, title, hits });
        }
      }
      cursor = page.hasMore ? page.nextCursor : undefined;
    } while (!stop && cursor);
    return { results, scanned, truncated };
  });
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw acp.RequestError.invalidParams(undefined, 'Extension params must be an object.');
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw acp.RequestError.invalidParams(undefined, `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function parseCatalog(value: unknown): { cwd?: string } {
  const params = record(value);
  return params.cwd === undefined ? {} : { cwd: text(params.cwd, 'cwd') };
}

function parseSession(value: unknown): { sessionId: string } {
  return { sessionId: text(record(value).sessionId, 'sessionId') };
}

function parseSelectModel(value: unknown): {
  providerId: string;
  modelId: string;
  variant?: string;
} {
  const params = record(value);
  return {
    providerId: text(params.providerId, 'providerId'),
    modelId: text(params.modelId, 'modelId'),
    ...(params.variant === undefined ? {} : { variant: text(params.variant, 'variant') }),
  };
}

function parsePermission(value: unknown): { mode: 'default' | 'auto' | 'bypassPermissions' } {
  const mode = record(value).mode;
  if (mode === 'default' || mode === 'auto' || mode === 'bypassPermissions') return { mode };
  throw acp.RequestError.invalidParams(undefined, 'Unsupported permission mode.');
}

function parseSearch(value: unknown): { query: string; limit: number } {
  const params = record(value);
  const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(params.limit, 100) : 30;
  return { query: text(params.query, 'query'), limit: Math.floor(limit) };
}
