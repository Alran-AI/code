import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';

import yaml from 'js-yaml';
import lockfile from 'proper-lockfile';

import { getConfig, getConfigPath, resetConfig, type Config } from './config.js';
import { alranApiModels } from './byok-config.js';
import { MANAGED_ALRAN_PROVIDER_ID, ALRAN_API_PROVIDER_ID } from './model-availability.js';

const LOCAL_CONFIG_FILE_MODE = 0o600;
const DANGEROUS_CONFIG_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const LOCAL_BYOK_CONFIG_ROOTS = ['alran_api', 'custom_provider'] as const;

export interface LocalByokConfigDraft {
  alran_api?: Record<string, unknown>;
  custom_provider?: Record<string, unknown>;
  alranModelSource?: 'token_plan' | 'alran_api_key';
  defaultModel?: string;
  defaultModelVariant?: string;
}

export interface LocalModelSelectionWriteInput {
  readonly modelKey: string;
  readonly variant?: string;
  readonly thinking?: { readonly effort?: string };
  readonly contextLimit?: number;
}

export interface ManagedAlranProviderSnapshot {
  readonly api?: string;
  readonly name?: string;
  readonly options?: unknown;
  readonly models: Record<string, unknown>;
  readonly model_order?: readonly string[];
}

/** Remove one legacy `provider.*` entry after its OAuth config moved to `custom_provider`. */
export async function removeLocalProviderConfig(
  providerId: string,
): Promise<{ readonly config: Config }> {
  const normalized = providerId.trim();
  if (!normalized || normalized.includes('.') || DANGEROUS_CONFIG_PATH_SEGMENTS.has(normalized)) {
    throw new LocalModelProviderConfigValidationError('Invalid provider id');
  }
  return withLockedConfig(async (raw) => {
    if (isPlainRecord(raw.provider)) delete raw.provider[normalized];
    return { write: true, value: undefined };
  }).then(({ config }) => ({ config }));
}

/** Replace the official Alran snapshot without taking ownership of BYOK roots. */
export async function replaceLocalManagedAlranProvider(
  provider: ManagedAlranProviderSnapshot,
): Promise<{ readonly config: Config }> {
  if (!isPlainRecord(provider) || !isPlainRecord(provider.models)) {
    throw new LocalModelProviderConfigValidationError('Invalid managed Alran provider snapshot');
  }
  assertSafeConfigRecord(provider);
  return withLockedConfig(async (raw) => {
    raw.provider = {
      ...(isPlainRecord(raw.provider) ? raw.provider : {}),
      [MANAGED_ALRAN_PROVIDER_ID]: structuredClone(provider),
    };
    return { write: true, value: undefined };
  }).then(({ config }) => ({ config }));
}

export interface LocalModelContextCompareAndSetResult {
  readonly config: Config;
  readonly updated: boolean;
}

class LocalModelProviderConfigValidationError extends Error {
  override name = 'LocalModelProviderConfigValidationError';
}

class LocalModelProviderConfigWriteError extends Error {
  override name = 'LocalModelProviderConfigWriteError';

  constructor() {
    super('Local runtime failed to update config file');
  }
}

/**
 * Lock-protected write path for the secret-bearing BYOK trees. The generic
 * config update API deliberately cannot reach these roots.
 */
export async function updateLocalByokConfig(
  mutate: (draft: LocalByokConfigDraft, currentConfig: Config) => void | Promise<void>,
): Promise<{ readonly config: Config }> {
  return withLockedConfig(async (raw, currentConfig) => {
    const draft: LocalByokConfigDraft = {
      alran_api: isPlainRecord(raw.alran_api) ? raw.alran_api : undefined,
      custom_provider: withoutEmptyEntries(
        isPlainRecord(raw.custom_provider) ? raw.custom_provider : undefined,
      ),
      alranModelSource:
        typeof raw.alranModelSource === 'string'
          ? (raw.alranModelSource as 'token_plan' | 'alran_api_key')
          : undefined,
      defaultModel: typeof raw.defaultModel === 'string' ? raw.defaultModel : undefined,
      defaultModelVariant:
        typeof raw.defaultModelVariant === 'string' ? raw.defaultModelVariant : undefined,
    };
    await mutate(draft, currentConfig);
    for (const root of LOCAL_BYOK_CONFIG_ROOTS) {
      const value = draft[root];
      if (value === undefined) {
        delete raw[root];
        continue;
      }
      if (!isPlainRecord(value)) {
        throw new LocalModelProviderConfigValidationError(`Invalid BYOK config subtree "${root}"`);
      }
      assertSafeConfigRecord(value);
      raw[root] = value;
    }
    setOptionalString(raw, 'alranModelSource', draft.alranModelSource);
    if (raw.defaultModel !== draft.defaultModel) {
      delete raw.defaultModelThinking;
      delete raw.defaultModelContextWindow;
    }
    setOptionalString(raw, 'defaultModel', draft.defaultModel);
    setOptionalString(raw, 'defaultModelVariant', draft.defaultModelVariant);
    return { write: true, value: undefined };
  }).then(({ config }) => ({ config }));
}

/** Atomically persist the default model and its optional variant. */
export async function updateLocalModelSelection(
  input: LocalModelSelectionWriteInput,
): Promise<{ readonly config: Config }> {
  const modelKey = input.modelKey.trim();
  if (!modelKey) {
    throw new LocalModelProviderConfigValidationError('Default model must not be empty');
  }
  if (
    input.contextLimit !== undefined &&
    (!Number.isSafeInteger(input.contextLimit) ||
      input.contextLimit <= 0 ||
      input.contextLimit > 2_147_483_647)
  )
    throw new LocalModelProviderConfigValidationError('Invalid default context');
  if (
    input.thinking?.effort !== undefined &&
    (typeof input.thinking.effort !== 'string' || !input.thinking.effort.trim())
  )
    throw new LocalModelProviderConfigValidationError('Invalid default effort');
  return withLockedConfig(async (raw, currentConfig) => {
    // Managed effort lock: never persist a conflicting effort. Equal-to-lock
    // is allowed (idempotent re-selection); undefined (clear) is allowed only
    // when it does not hide a conflict — a clear would silently drop the
    // user's stored choice the lock overrides anyway, but persisting *any*
    // effort different from the lock is rejected so the file can never
    // contradict the managed setting.
    const lockedEffortLevel = currentConfig.lockedEffortLevel?.trim();
    const requestedEffort = input.thinking?.effort?.trim();
    if (lockedEffortLevel && requestedEffort && requestedEffort !== lockedEffortLevel) {
      throw new LocalModelProviderConfigValidationError(
        `lockedEffortLevel "${lockedEffortLevel}" is managed and overrides the requested effort "${requestedEffort}"; refusing to persist a conflicting default effort`,
      );
    }
    raw.defaultModel = modelKey;
    if (input.contextLimit === undefined) delete raw.defaultModelContextWindow;
    else raw.defaultModelContextWindow = input.contextLimit;
    if (input.thinking?.effort === undefined) delete raw.defaultModelThinking;
    else raw.defaultModelThinking = { effort: input.thinking.effort };
    if (input.variant === undefined) delete raw.defaultModelVariant;
    else raw.defaultModelVariant = input.variant;
    return { write: true, value: undefined };
  }).then(({ config }) => ({ config }));
}

/** Compare, remote-test, and persist a managed Alran model Context under one config lock. */
export async function compareAndSetLocalModelContext(
  input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly expectedContextLimit: number;
    readonly contextLimit: number;
  },
  beforeCommit: (currentConfig: Config) => Promise<boolean>,
): Promise<LocalModelContextCompareAndSetResult> {
  const modelId = input.modelId.trim();
  if (
    (input.providerId !== MANAGED_ALRAN_PROVIDER_ID &&
      input.providerId !== ALRAN_API_PROVIDER_ID) ||
    !modelId ||
    DANGEROUS_CONFIG_PATH_SEGMENTS.has(modelId)
  ) {
    throw new LocalModelProviderConfigValidationError('Invalid Alran model context target');
  }
  const outcome = await withLockedConfig(async (raw, currentConfig) => {
    const model =
      input.providerId === MANAGED_ALRAN_PROVIDER_ID
        ? currentConfig.provider?.[input.providerId]?.models?.[modelId]
        : alranApiModels(currentConfig)[modelId];
    if (
      input.providerId === ALRAN_API_PROVIDER_ID &&
      !model?.contextWindowOptions?.includes(input.contextLimit)
    ) {
      throw new LocalModelProviderConfigValidationError('Invalid Alran API context limit');
    }
    if (model?.limit?.context !== input.expectedContextLimit) {
      return { write: false, value: false };
    }
    if (!(await beforeCommit(currentConfig))) return { write: false, value: false };
    const path =
      input.providerId === MANAGED_ALRAN_PROVIDER_ID
        ? ['alranModelContextLimits', modelId]
        : ['alran_api', 'modelContextLimits', modelId];
    setNestedValue(raw, path, input.contextLimit);
    return { write: true, value: true };
  });
  return { config: outcome.config, updated: outcome.value };
}

async function withLockedConfig<T>(
  operation: (
    raw: Record<string, unknown>,
    currentConfig: Config,
  ) => Promise<{ readonly write: boolean; readonly value: T }>,
): Promise<{ readonly config: Config; readonly value: T }> {
  const configPath = getConfigPath();
  let release: (() => Promise<void>) | undefined;
  try {
    await fs.promises.mkdir(dirname(configPath), { recursive: true });
    await fs.promises.writeFile(configPath, '', { flag: 'a', mode: LOCAL_CONFIG_FILE_MODE });
    await fs.promises.chmod(configPath, LOCAL_CONFIG_FILE_MODE);
    release = await lockfile.lock(configPath, {
      stale: 10_000,
      retries: { retries: 20, factor: 1, minTimeout: 5, maxTimeout: 25 },
    });
    const raw = readLocalRawConfig(configPath);
    resetConfig();
    const outcome = await operation(raw, getConfig());
    if (outcome.write) {
      assertSafeConfigRecord(raw);
      await atomicWriteFile(configPath, yaml.dump(raw, { indent: 2, lineWidth: -1, noRefs: true }));
      resetConfig();
    }
    return { config: getConfig(), value: outcome.value };
  } catch (error) {
    if (
      error instanceof LocalModelProviderConfigValidationError ||
      error instanceof LocalModelProviderConfigWriteError
    ) {
      throw error;
    }
    throw new LocalModelProviderConfigWriteError();
  } finally {
    await release?.().catch(() => undefined);
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  // Replace the real file: renaming onto a symlink would swap the link itself
  // for a regular file and cut it off from the settings it was managing.
  const targetPath = await fs.promises.realpath(filePath).catch(() => filePath);
  const tmpPath = join(dirname(targetPath), `.config-tmp-${randomBytes(6).toString('hex')}`);
  let created = false;
  try {
    const mode = LOCAL_CONFIG_FILE_MODE;
    const temporary = await fs.promises.open(tmpPath, 'wx', mode);
    created = true;
    try {
      await temporary.writeFile(content, 'utf-8');
      await temporary.chmod(mode);
    } finally {
      await temporary.close();
    }
    await fs.promises.rename(tmpPath, targetPath);
  } catch {
    if (created) await fs.promises.unlink(tmpPath).catch(() => undefined);
    throw new LocalModelProviderConfigWriteError();
  }
}

function readLocalRawConfig(configPath: string): Record<string, unknown> {
  // Callers create missing files before locking. A read failure must abort the
  // update rather than turn an existing configuration into an empty document.
  const source = fs.readFileSync(configPath, 'utf-8');
  let parsed: unknown;
  try {
    parsed = yaml.load(source);
  } catch {
    // YAML errors include source snippets, which may contain credentials.
    throw new LocalModelProviderConfigValidationError('Invalid config.yaml: unable to parse YAML');
  }
  if (parsed == null) return {};
  if (!isPlainRecord(parsed) || Object.getPrototypeOf(parsed) !== Object.prototype) {
    throw new LocalModelProviderConfigValidationError('Invalid config.yaml: expected a YAML mapping');
  }
  return parsed;
}

function withoutEmptyEntries(
  subtree: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!subtree) return undefined;
  return Object.fromEntries(Object.entries(subtree).filter(([, value]) => isPlainRecord(value)));
}

function setOptionalString(
  raw: Record<string, unknown>,
  key: 'alranModelSource' | 'defaultModel' | 'defaultModelVariant',
  value: string | undefined,
): void {
  if (value === undefined) delete raw[key];
  else raw[key] = value;
}

function setNestedValue(
  root: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  const key = path.at(-1);
  if (!key) throw new LocalModelProviderConfigValidationError('Invalid config path');
  let target = root;
  for (const segment of path.slice(0, -1)) {
    if (!segment || DANGEROUS_CONFIG_PATH_SEGMENTS.has(segment)) {
      throw new LocalModelProviderConfigValidationError('Invalid config path');
    }
    const current = target[segment];
    if (isPlainRecord(current)) target = current;
    else {
      const child: Record<string, unknown> = {};
      target[segment] = child;
      target = child;
    }
  }
  target[key] = value;
}

function assertSafeConfigRecord(record: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(record)) {
    if (!key || DANGEROUS_CONFIG_PATH_SEGMENTS.has(key)) {
      throw new LocalModelProviderConfigValidationError(
        `Local runtime cannot update config field segment "${key}"`,
      );
    }
    if (isPlainRecord(value)) assertSafeConfigRecord(value);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
