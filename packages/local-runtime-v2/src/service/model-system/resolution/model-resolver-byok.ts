import type { Api } from '@earendil-works/pi-ai';
import {
  alranApiModels,
  resolveOttiliApiKey,
  resolveOttiliGatewayBaseUrl,
} from '@alran/config';

import { resolveAlranApiDefaultBaseUrl } from '../catalog/alran-api.js';
import type {
  LocalByokProviderConfig,
  LocalCustomProviderConfig,
  LocalModelCompatOverrides,
  LocalModelConfig,
  LocalModelsConfig,
} from '../contracts.js';
import { mergeProviderHeaders } from '../connectivity/provider-request.js';
import {
  isModelProviderApi,
  MANAGED_ALRAN_PROVIDER_ID,
  ALRAN_API_PROVIDER_ID,
} from '../identity.js';

const BYOK_FALLBACK_MODEL_LIMITS = {
  contextWindow: 200_000,
  maxTokens: 16_384,
} as const;

export interface ByokResolutionPlan {
  readonly provider: string;
  readonly api: Api;
  readonly apiKey?: string;
  readonly authProvider?: string;
  readonly runtimeProvider?: string;
  readonly baseUrl: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly cost?: LocalModelConfig['cost'];
  readonly configHeaders?: Record<string, string>;
  readonly modelCompat?: LocalModelCompatOverrides;
}

export function planAlranApiResolution(input: {
  readonly byok: LocalByokProviderConfig | undefined;
  readonly providerConfig: LocalModelsConfig | undefined;
  readonly modelId: string;
  readonly catalog: {
    readonly contextWindow: number;
    readonly maxTokens: number;
    readonly fromCatalog: boolean;
  };
}): ByokResolutionPlan | undefined {
  const config = input.byok?.alran_api;
  // A stored Ottili key wins; `ALRAN_API_KEY` is the environment override.
  const apiKey = config?.apiKey?.trim() || resolveOttiliApiKey();
  if (!config && !apiKey) return undefined;
  if (!apiKey) {
    throw new Error(
      'LocalModelResolver: no Ottili API key configured. Run `alran login` or set ALRAN_API_KEY.',
    );
  }
  const catalogModel = alranApiModels({ provider: input.providerConfig, alran_api: config })[
    input.modelId
  ];
  return {
    provider: ALRAN_API_PROVIDER_ID,
    api: 'openai-completions',
    apiKey,
    baseUrl: config?.baseURL?.trim() || resolveAlranApiDefaultBaseUrl(),
    contextWindow:
      catalogModel?.limit?.context ??
      (input.catalog.fromCatalog
        ? input.catalog.contextWindow
        : BYOK_FALLBACK_MODEL_LIMITS.contextWindow),
    maxTokens:
      catalogModel?.limit?.output ??
      (input.catalog.fromCatalog ? input.catalog.maxTokens : BYOK_FALLBACK_MODEL_LIMITS.maxTokens),
  };
}

/**
 * Resolve the first-party provider through the stored Ottili Platform session.
 *
 * Signing in with `alran login` issues a Platform session; the Platform gateway
 * accepts that session id as a bearer credential, so the model call needs no
 * minted API key. The gateway base URL follows the environment the session was
 * created in, so a development sign-in never talks to production.
 */
export function planPlatformSessionResolution(input: {
  readonly session: {
    readonly sessionId: string;
    readonly platformEnv: 'dev' | 'prod';
    readonly companyId?: string;
    readonly projectId?: string;
  };
  readonly providerConfig: LocalModelsConfig | undefined;
  readonly byok: LocalByokProviderConfig | undefined;
  readonly modelId: string;
  readonly catalog: {
    readonly contextWindow: number;
    readonly maxTokens: number;
    readonly fromCatalog: boolean;
  };
}): ByokResolutionPlan {
  const catalogModel = alranApiModels({
    provider: input.providerConfig,
    alran_api: input.byok?.alran_api,
  })[input.modelId];
  // The gateway attributes a session's request to the company and project the CLI works in: the
  // company the session acts for, and the project chosen with `alran config project` (else the
  // company's default project).
  const sessionHeaders: Record<string, string> = {
    ...(input.session.companyId ? { 'x-ottili-company': input.session.companyId } : {}),
    ...(input.session.projectId ? { 'x-ottili-project': input.session.projectId } : {}),
  };
  return {
    ...(Object.keys(sessionHeaders).length > 0 ? { configHeaders: sessionHeaders } : {}),
    provider: ALRAN_API_PROVIDER_ID,
    api: 'openai-completions',
    apiKey: input.session.sessionId,
    baseUrl:
      input.byok?.alran_api?.baseURL?.trim() ||
      resolveOttiliGatewayBaseUrl(input.session.platformEnv),
    contextWindow:
      catalogModel?.limit?.context ??
      (input.catalog.fromCatalog
        ? input.catalog.contextWindow
        : BYOK_FALLBACK_MODEL_LIMITS.contextWindow),
    maxTokens:
      catalogModel?.limit?.output ??
      (input.catalog.fromCatalog ? input.catalog.maxTokens : BYOK_FALLBACK_MODEL_LIMITS.maxTokens),
  };
}

export function planCustomProviderResolution(input: {
  readonly byok: LocalByokProviderConfig | undefined;
  readonly provider: string;
  readonly providerKey: string;
  readonly modelId: string;
}): ByokResolutionPlan | undefined {
  const config = input.byok?.custom_provider?.[input.providerKey];
  if (!config || config.enabled === false) return undefined;
  const modelConfig = config.models?.[input.modelId];
  if (!modelConfig) return undefined;
  const credentials = resolveCustomProviderCredentials(config, input);
  const configHeaders = mergeProviderHeaders(
    readStringRecord(config.options?.headers),
    readStringRecord(modelConfig.headers),
  );
  const modelCompat = readModelCompat(modelConfig.compat);
  return {
    provider: input.provider,
    api: resolveCustomProviderApi(config.api),
    ...credentials,
    ...customProviderLimits(modelConfig),
    ...(modelConfig.cost ? { cost: modelConfig.cost } : {}),
    ...(configHeaders ? { configHeaders } : {}),
    ...(modelCompat ? { modelCompat } : {}),
  };
}

function resolveCustomProviderCredentials(
  config: LocalCustomProviderConfig,
  input: { readonly provider: string; readonly providerKey: string },
): Pick<ByokResolutionPlan, 'apiKey' | 'authProvider' | 'runtimeProvider' | 'baseUrl'> {
  const authProvider =
    config.kind === 'oauth' || config.options?.authMode === 'oauth' ? input.providerKey : undefined;
  const apiKey = config.options?.apiKey?.trim();
  if (!apiKey && !authProvider) {
    throw new Error(`LocalModelResolver: api_key not configured for provider "${input.provider}".`);
  }
  const baseUrl = config.options?.baseURL?.trim();
  if (!baseUrl) {
    throw new Error(
      `LocalModelResolver: base_url not configured for provider "${input.provider}".`,
    );
  }
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(authProvider ? { authProvider, runtimeProvider: authProvider } : {}),
    baseUrl,
  };
}

function customProviderLimits(
  modelConfig: LocalModelConfig,
): Pick<ByokResolutionPlan, 'contextWindow' | 'maxTokens'> {
  return {
    contextWindow: modelConfig.limit?.context ?? BYOK_FALLBACK_MODEL_LIMITS.contextWindow,
    maxTokens: byokEffectiveOutputLimit(modelConfig),
  };
}

/**
 * Output budget a real BYOK turn sends for this model, configured limit or
 * default. The connection probe sends the same value so it stays a dry run of
 * the first real turn; a budget rejection can then only be a real one.
 */
export function byokEffectiveOutputLimit(modelConfig: LocalModelConfig | undefined): number {
  return modelConfig?.limit?.output ?? BYOK_FALLBACK_MODEL_LIMITS.maxTokens;
}

function resolveCustomProviderApi(value: unknown): Api {
  if (
    typeof value === 'string' &&
    (isModelProviderApi(value) || value === 'openai-codex-responses')
  ) {
    return value;
  }
  return 'anthropic-messages';
}

export function firstBuiltinModel(
  providerConfig: LocalModelsConfig | undefined,
): { readonly provider: string; readonly modelId: string } | undefined {
  const preferredModelId = Object.keys(
    providerConfig?.[MANAGED_ALRAN_PROVIDER_ID]?.models ?? {},
  )[0];
  if (preferredModelId) return { provider: MANAGED_ALRAN_PROVIDER_ID, modelId: preferredModelId };
  return Object.entries(providerConfig ?? {}).flatMap(([provider, config]) => {
    const modelId = Object.keys(config.models ?? {})[0];
    return modelId ? [{ provider, modelId }] : [];
  })[0];
}

export function readStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Keys of `LocalModelCompatOverrides` whose declared value is a boolean. */
type BooleanCompatKey = {
  [K in keyof LocalModelCompatOverrides]-?: boolean extends LocalModelCompatOverrides[K]
    ? K
    : never;
}[keyof LocalModelCompatOverrides];

const BOOLEAN_COMPAT_KEYS = [
  'supportsStore',
  'supportsDeveloperRole',
  'supportsReasoningEffort',
  'supportsUsageInStreaming',
  'requiresToolResultName',
  'requiresAssistantAfterToolResult',
  'requiresThinkingAsText',
  'requiresReasoningContentOnAssistantMessages',
  'supportsStrictMode',
  'supportsLongCacheRetention',
  'supportsEagerToolInputStreaming',
  'supportsCacheControlOnTools',
  'supportsTemperature',
  'sendSessionAffinityHeaders',
  'sendSessionIdHeader',
  'zaiToolStream',
  'forceAdaptiveThinking',
  'allowEmptySignature',
] as const satisfies readonly BooleanCompatKey[];

const MAX_TOKENS_FIELDS = [
  'max_tokens',
  'max_completion_tokens',
] as const satisfies readonly NonNullable<LocalModelCompatOverrides['maxTokensField']>[];

const THINKING_FORMATS = [
  'openai',
  'openrouter',
  'together',
  'deepseek',
  'zai',
  'qwen',
  'qwen-chat-template',
  'string-thinking',
  'ant-ling',
] as const satisfies readonly NonNullable<LocalModelCompatOverrides['thinkingFormat']>[];

const CACHE_CONTROL_FORMATS = ['anthropic'] as const satisfies readonly NonNullable<
  LocalModelCompatOverrides['cacheControlFormat']
>[];

function readCompatEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' ? allowed.find((option) => option === value) : undefined;
}

/**
 * Read model-level compatibility overrides out of untrusted provider config.
 *
 * The `custom_provider` config subtree is persisted as opaque JSON, so each field is
 * accepted only at its declared type. A value of the wrong type is dropped rather than
 * forwarded, because pi treats any present field as an explicit override and a truthy
 * string such as `"false"` would otherwise invert the intended behavior.
 */
function readModelCompat(value: unknown): LocalModelCompatOverrides | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source: Record<string, unknown> = { ...value };
  const compat: LocalModelCompatOverrides = {};
  for (const key of BOOLEAN_COMPAT_KEYS) {
    const candidate = source[key];
    if (typeof candidate === 'boolean') compat[key] = candidate;
  }
  const maxTokensField = readCompatEnum(source.maxTokensField, MAX_TOKENS_FIELDS);
  if (maxTokensField) compat.maxTokensField = maxTokensField;
  const thinkingFormat = readCompatEnum(source.thinkingFormat, THINKING_FORMATS);
  if (thinkingFormat) compat.thinkingFormat = thinkingFormat;
  const cacheControlFormat = readCompatEnum(source.cacheControlFormat, CACHE_CONTROL_FORMATS);
  if (cacheControlFormat) compat.cacheControlFormat = cacheControlFormat;
  return Object.keys(compat).length > 0 ? compat : undefined;
}

