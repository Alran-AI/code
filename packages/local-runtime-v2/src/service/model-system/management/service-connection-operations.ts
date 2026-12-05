import { ALRAN_API_PROVIDER_ID, parseProviderId } from '../resolution/model-key.js';
import { MANAGED_ALRAN_PROVIDER_ID } from '../identity.js';
import type { DiscoveredModel } from '../connectivity/discover-models.js';
import { customProviderKind } from '../catalog/list-models.js';
import { ModelProviderServiceContext } from './service-context.js';
import { LocalModelProviderError, type ModelProviderTestOutcome } from '../contracts.js';
import { enqueueProviderMutation, requireCacheStatusView } from './service-helpers.js';

export async function testProvider(
  context: ModelProviderServiceContext,
  providerId: string,
  opts?: { apiKeyOverride?: string },
): Promise<ModelProviderTestOutcome> {
  if (parseProviderId(providerId)?.source === 'alran_api') {
    return enqueueProviderMutation(context.alranMutationKey(), () =>
      testProviderNow(context, providerId, opts),
    );
  }
  return testProviderNow(context, providerId, opts);
}

async function testProviderNow(
  context: ModelProviderServiceContext,
  providerId: string,
  opts?: { apiKeyOverride?: string },
): Promise<ModelProviderTestOutcome> {
  const target = context.resolveTestTarget(providerId, undefined, {
    ...(opts?.apiKeyOverride ? { apiKeyOverride: opts.apiKeyOverride } : {}),
  });
  const result = await context.testResolvedTarget(target);
  const entry = context.toCacheEntry(result, target.fingerprint);
  await context.deps.cache.setProviderStatus(target.cacheKey, entry);
  return { ok: result.ok, status: requireCacheStatusView(entry) };
}

export async function testModel(
  context: ModelProviderServiceContext,
  providerId: string,
  modelId: string,
): Promise<ModelProviderTestOutcome> {
  if (parseProviderId(providerId)?.source === 'alran_api') {
    return enqueueProviderMutation(context.alranMutationKey(), () =>
      testModelNow(context, providerId, modelId),
    );
  }
  return testModelNow(context, providerId, modelId);
}

async function testModelNow(
  context: ModelProviderServiceContext,
  providerId: string,
  modelId: string,
): Promise<ModelProviderTestOutcome> {
  const target = context.resolveTestTarget(providerId, modelId);
  const result = await context.testResolvedTarget(target);
  const entry = context.toCacheEntry(result, target.fingerprint);
  await context.deps.cache.setModelStatus(target.cacheKey, entry);
  // A successful test may verify vision input support the saved config does not
  // declare yet (discovered models have no modality metadata): persist it so
  // new sessions can read images with this model.
  if (result.ok) {
    await context.applyVerifiedVisionCapability(providerId, modelId, result.vision);
  }
  return {
    ok: result.ok,
    status: requireCacheStatusView(entry),
    ...(result.vision ? { vision: result.vision } : {}),
    ...(result.visionDetail ? { visionDetail: result.visionDetail } : {}),
  };
}

export async function discoverModels(
  context: ModelProviderServiceContext,
  providerId: string,
): Promise<DiscoveredModel[]> {
  const discoverer = context.deps.discoverer;
  if (!discoverer) {
    throw new LocalModelProviderError(
      503,
      'Model discovery is not configured',
      'MODEL_DISCOVERY_UNAVAILABLE',
    );
  }
  const target = context.resolveDiscoveryTarget(providerId);
  const result = await discoverer.discover(target);
  if (!result.ok) {
    throw new LocalModelProviderError(502, result.errorMessage, result.errorCode);
  }
  return result.models;
}

export function assertModelSelectable(
  context: ModelProviderServiceContext,
  providerId: string,
  modelId: string,
): void {
  const config = context.deps.configGetter();
  if (
    providerId === MANAGED_ALRAN_PROVIDER_ID &&
    config.alranModelSource === 'alran_api_key'
  ) {
    context.resolveTestTarget(ALRAN_API_PROVIDER_ID, modelId);
    return;
  }
  const parsed = parseProviderId(providerId);
  if (parsed?.source === 'custom_provider') {
    const provider = config.custom_provider?.[parsed.providerKey];
    if (provider && customProviderKind(provider) === 'oauth') return;
  }
  if (parsed?.source !== 'custom_provider' && parsed?.source !== 'alran_api') return;
  context.resolveTestTarget(providerId, modelId);
}
