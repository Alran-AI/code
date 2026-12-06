import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  LocalByokConfigDraft,
  LocalModelConfig,
  LocalRuntimeConfig,
  ModelConnectionTestResult,
  ModelConnectionTestTarget,
  VisionProbeState,
} from '../contracts.js';
import { LocalModelCache } from '../catalog/model-cache.js';
import { LocalModelProviderService } from './service.js';

const PROVIDER_KEY = 'hetzner-inference';
const MODEL_ID = 'Qwen/Qwen3.8-27B';
const PROVIDER_ID = `custom_provider:${PROVIDER_KEY}`;

let dataDir: string;

interface Harness {
  service: LocalModelProviderService;
  config: LocalRuntimeConfig;
  testResult: { set(result: ModelConnectionTestResult): void };
  configWrites: number;
  setModel(model: LocalModelConfig): void;
}

function makeHarness(testVision: VisionProbeState | undefined): Harness {
  const discoveredModel: LocalModelConfig = { configuration_source: 'discovered' };
  const config: LocalRuntimeConfig = {
    dataDir,
    provider: {
      alran: {
        options: { authMode: 'managed-login', baseURL: 'https://managed.example/v1' },
        models: { 'Alran-M3': { name: 'Alran M3' } },
      },
    },
    defaultModel: 'alran/Alran-M3',
    custom_provider: {
      [PROVIDER_KEY]: {
        name: 'Hetzner Inference',
        kind: 'custom',
        enabled: true,
        api: 'openai-completions',
        options: {
          apiKey: 'sk-hetzner-test',
          baseURL: 'https://inference.hetzner.com/v1',
          authMode: 'api-key',
        },
        models: { [MODEL_ID]: discoveredModel },
      },
    },
  };
  let result: ModelConnectionTestResult = { ok: true, ...(testVision ? { vision: testVision } : {}) };
  let configWrites = 0;
  const service = new LocalModelProviderService({
    configGetter: () => config,
    updateByokConfig: (mutate) => {
      const draft: LocalByokConfigDraft = {
        custom_provider: JSON.parse(JSON.stringify(config.custom_provider)),
        defaultModel: config.defaultModel,
      };
      return Promise.resolve(mutate(draft, config)).then(() => {
        configWrites += 1;
        config.custom_provider = draft.custom_provider as LocalRuntimeConfig['custom_provider'];
        config.defaultModel = draft.defaultModel;
        return { config };
      });
    },
    cache: new LocalModelCache(() => dataDir),
    tester: {
      test: async (
        _key: string,
        _target: ModelConnectionTestTarget,
      ): Promise<ModelConnectionTestResult> => result,
    },
    selectModel: vi.fn(async () => undefined),
    now: () => 1_750_000_000_000,
    randomHex: () => 'a1b2c3',
  });
  return {
    service,
    config,
    testResult: { set: (next) => (result = next) },
    get configWrites() {
      return configWrites;
    },
    setModel(model) {
      const provider = config.custom_provider?.[PROVIDER_KEY];
      if (provider?.models) provider.models[MODEL_ID] = model;
    },
  };
}

describe('verified vision capability persistence', () => {
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'alran-vision-cap-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('persists image input modalities after a model test verifies vision support', async () => {
    const { service, config } = makeHarness('supported');

    const outcome = await service.testModel(PROVIDER_ID, MODEL_ID);

    expect(outcome.ok).toBe(true);
    expect(outcome.vision).toBe('supported');
    const model = config.custom_provider?.[PROVIDER_KEY]?.models?.[MODEL_ID];
    expect(model?.attachment).toBe(true);
    expect(model?.modalities).toEqual({ input: ['text', 'image'], output: ['text'] });
    expect(model?.configuration_source).toBe('discovered');
  });

  it('does not touch the config when the probe is inconclusive', async () => {
    const { service, config } = makeHarness('unknown');

    const outcome = await service.testModel(PROVIDER_ID, MODEL_ID);

    expect(outcome.ok).toBe(true);
    expect(outcome.vision).toBe('unknown');
    const model = config.custom_provider?.[PROVIDER_KEY]?.models?.[MODEL_ID];
    expect(model).toEqual({ configuration_source: 'discovered' });
  });

  it('does not touch the config when the provider rejects image input', async () => {
    const { service } = makeHarness('unsupported');

    const outcome = await service.testModel(PROVIDER_ID, MODEL_ID);

    expect(outcome.ok).toBe(true);
    expect(outcome.vision).toBe('unsupported');
  });

  it('does not rewrite a model that already declares image input', async () => {
    const harness = makeHarness('supported');
    harness.setModel({
      configuration_source: 'discovered',
      attachment: true,
      modalities: { input: ['text', 'image'], output: ['text'] },
    });

    await harness.service.testModel(PROVIDER_ID, MODEL_ID);

    expect(harness.configWrites).toBe(0);
  });

  it('does not rewrite on a failed connection test', async () => {
    const harness = makeHarness('supported');
    harness.testResult.set({ ok: false, errorCode: 'http_500', errorMessage: 'HTTP 500' });

    const outcome = await harness.service.testModel(PROVIDER_ID, MODEL_ID);

    expect(outcome.ok).toBe(false);
    expect(harness.configWrites).toBe(0);
  });

  it('stamps image input modalities onto the tested model when a candidate is saved', async () => {
    const harness = makeHarness('supported');
    // Fresh onboarding: the provider is not in the config yet.
    delete harness.config.custom_provider?.[PROVIDER_KEY];

    const outcome = await harness.service.saveUserModelProviderCandidate({
      candidate: {
        name: 'Hetzner Inference',
        baseUrl: 'https://inference.hetzner.com/v1',
        apiKey: 'sk-hetzner-test',
        apiFormat: 'openai-completions',
        models: [{ modelId: MODEL_ID, configurationSource: 'discovered' }],
      },
      modelId: MODEL_ID,
      saveAndUse: false,
    });

    expect(outcome.ok).toBe(true);
    const saved = Object.entries(harness.config.custom_provider ?? {});
    expect(saved.length).toBe(1);
    const model = saved[0][1]?.models?.[MODEL_ID];
    expect(model?.modalities).toEqual({ input: ['text', 'image'], output: ['text'] });
    expect(model?.attachment).toBe(true);
    expect(model?.configuration_source).toBe('discovered');
  });

  it('keeps the tested model text-only on save when the probe rejects image input', async () => {
    const harness = makeHarness('unsupported');
    delete harness.config.custom_provider?.[PROVIDER_KEY];

    const outcome = await harness.service.saveUserModelProviderCandidate({
      candidate: {
        name: 'Hetzner Inference',
        baseUrl: 'https://inference.hetzner.com/v1',
        apiKey: 'sk-hetzner-test',
        apiFormat: 'openai-completions',
        models: [{ modelId: MODEL_ID, configurationSource: 'discovered' }],
      },
      modelId: MODEL_ID,
      saveAndUse: false,
    });

    expect(outcome.ok).toBe(true);
    const model = Object.values(harness.config.custom_provider ?? {})[0]?.models?.[MODEL_ID];
    expect(model?.modalities).toBeUndefined();
  });
});
