import { describe, expect, it } from 'vitest';
import {
  CONCISE_OUTPUT_STYLE_PROMPT,
  EXPLANATORY_OUTPUT_STYLE_PROMPT,
} from '@alran/config';

import type { LocalConversationRuntimeConfig } from '../../../../../model-system/index.js';
import type { SessionRecord } from '../../../../../session-system/index.js';
import type { AgentExecutionSnapshot } from '../contracts.js';
import { LocalAgentConfigBuilder, readOutputStyleAddition } from './local-agent-config-builder.js';

function runtimeConfig(outputStyle: unknown): LocalConversationRuntimeConfig {
  return {
    dataDir: '/tmp/output-style-injection',
    provider: {
      test: { models: { 'test-model': { limit: { context: 128_000, output: 8_192 } } } },
    },
    defaultModel: 'test/test-model',
    ...(outputStyle === undefined ? {} : { outputStyle }),
  } as LocalConversationRuntimeConfig;
}

function sessionRecord(): SessionRecord {
  return {
    sessionId: 'session-output-style',
    agentName: 'main',
    workspaceDir: '/tmp/output-style-injection',
    runtime: 'local',
    sessionType: 'root',
    sessionKind: 'ordinary',
    archived: false,
    status: 'active',
    createdAtMs: 1,
    updatedAtMs: 1,
  } as SessionRecord;
}

function agentSnapshot(): AgentExecutionSnapshot {
  return {
    agentName: 'main',
    systemPrompt: 'You are a test agent.',
  };
}

function builder(outputStyle: unknown) {
  return new LocalAgentConfigBuilder({
    config: () => runtimeConfig(outputStyle),
    skills: {
      listRuntimeSkills: async () => ({ skills: [] }),
      renderCatalog: async () => '',
    },
    staticPrompts: {
      readBasePrompt: async () => '',
      readSessionPrompt: async () => '',
      readProjectInstructions: async () => '',
      readGlobalInstructions: async () => '',
    },
  });
}

async function buildSystemPrompt(outputStyle: unknown): Promise<string> {
  const config = await builder(outputStyle).build({
    session: sessionRecord(),
    agent: agentSnapshot(),
    isSessionFirstTurn: false,
  });
  return config.system_prompt as string;
}

describe('output-style system prompt injection', () => {
  it('readOutputStyleAddition renders built-ins and custom text once', () => {
    expect(readOutputStyleAddition(() => runtimeConfig('concise'))).toBe(
      CONCISE_OUTPUT_STYLE_PROMPT,
    );
    expect(readOutputStyleAddition(() => runtimeConfig('explanatory'))).toBe(
      EXPLANATORY_OUTPUT_STYLE_PROMPT,
    );
    expect(readOutputStyleAddition(() => runtimeConfig('be terse'))).toBe(
      'Output style (chosen by the user): be terse',
    );
  });

  it('readOutputStyleAddition returns empty for default / absent / non-string', () => {
    expect(readOutputStyleAddition(() => runtimeConfig('default'))).toBe('');
    expect(readOutputStyleAddition(() => runtimeConfig(undefined))).toBe('');
    expect(readOutputStyleAddition(() => runtimeConfig(42))).toBe('');
    expect(readOutputStyleAddition(() => runtimeConfig(null))).toBe('');
  });

  it('readOutputStyleAddition degrades to empty when the config read throws', () => {
    expect(() =>
      readOutputStyleAddition(() => {
        throw new Error('config unavailable');
      }),
    ).not.toThrow();
    expect(
      readOutputStyleAddition(() => {
        throw new Error('config unavailable');
      }),
    ).toBe('');
  });

  it('injects the concise addition exactly once into the built system prompt', async () => {
    const prompt = await buildSystemPrompt('concise');
    expect(prompt.split(CONCISE_OUTPUT_STYLE_PROMPT)).toHaveLength(2);
    // Only the environment follows: it differs per project and would end the cached part before it.
    const rest = prompt.slice(prompt.indexOf(CONCISE_OUTPUT_STYLE_PROMPT));
    expect(rest.startsWith(`${CONCISE_OUTPUT_STYLE_PROMPT}\n\n# Environment\n`)).toBe(true);
  });

  it('injects the explanatory addition exactly once', async () => {
    const prompt = await buildSystemPrompt('explanatory');
    expect(prompt.split(EXPLANATORY_OUTPUT_STYLE_PROMPT)).toHaveLength(2);
  });

  it('injects custom free-text style verbatim via the addition wrapper', async () => {
    const prompt = await buildSystemPrompt('answer in bullet points');
    expect(prompt).toContain('Output style (chosen by the user): answer in bullet points');
    expect(prompt.split('Output style (chosen by the user): answer in bullet points')).toHaveLength(2);
  });

  it('default style adds zero bytes: prompt is byte-identical to the absent-style prompt', async () => {
    const withDefault = await buildSystemPrompt('default');
    const absent = await buildSystemPrompt(undefined);
    expect(withDefault).toBe(absent);
    expect(withDefault).not.toContain('Output style:');
    expect(withDefault).not.toContain('Output style (chosen by the user):');
  });

  it('config-throw during the output-style read does not fail prompt assembly', async () => {
    // The builder calls config() for the rest of assembly too, so a fully
    // throwing config cannot build at all; the tolerant seam is proven by
    // readOutputStyleAddition above. Here a throwing outputStyle getter on an
    // otherwise-valid config must degrade to the default (absent) prompt.
    const throwingConfig = {
      get outputStyle(): string {
        throw new Error('outputStyle unavailable');
      },
      dataDir: '/tmp/output-style-injection',
      provider: {
        test: { models: { 'test-model': { limit: { context: 128_000, output: 8_192 } } } },
      },
      defaultModel: 'test/test-model',
    } as unknown as LocalConversationRuntimeConfig;
    const throwingBuilder = new LocalAgentConfigBuilder({
      config: () => throwingConfig,
      skills: {
        listRuntimeSkills: async () => ({ skills: [] }),
        renderCatalog: async () => '',
      },
      staticPrompts: {
        readBasePrompt: async () => '',
        readSessionPrompt: async () => '',
        readProjectInstructions: async () => '',
        readGlobalInstructions: async () => '',
      },
    });
    const built = await throwingBuilder.build({
      session: sessionRecord(),
      agent: agentSnapshot(),
      isSessionFirstTurn: false,
    });
    const prompt = built.system_prompt as string;
    expect(prompt).not.toContain('Output style');
    expect(prompt).toBe(await buildSystemPrompt(undefined));
  });
});
