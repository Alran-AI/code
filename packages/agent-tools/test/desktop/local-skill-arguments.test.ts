import { describe, expect, it, vi } from 'vitest';

import { LocalSkillTool } from '../../src/desktop/local-skill.js';
import type {
  LocalRuntimeToolContext,
  LocalSkillBackgroundSpawnInput,
  LocalSkillBackgroundSpawnResult,
} from '../../src/desktop/types.js';

function makeContext(
  overrides: Partial<LocalRuntimeToolContext> = {},
): LocalRuntimeToolContext {
  return {
    sessionId: 'skill-session',
    turnId: 'turn-1',
    toolCallId: 'call-1',
    agentName: 'alran',
    loadedSkills: new Set<string>(),
    ...overrides,
  };
}

describe('LocalSkillTool skill arguments', () => {
  it('schema exposes optional arguments + namedArguments', async () => {
    const { LocalSkillToolDef } = await import('../../src/desktop/builtin-defs.js');
    const props = (LocalSkillToolDef.schema as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props)).toEqual(
      expect.arrayContaining(['name', 'background', 'arguments', 'namedArguments']),
    );
  });

  it('inline: fills $1/$ARGUMENTS/$name in returned text and surfaces args in details', async () => {
    const readSkill = vi.fn(async () => ({
      content: 'hello $1 mode=$mode all=$ARGUMENTS $$literals',
      location: '/skills/demo/SKILL.md',
      sourceKind: 'local',
    }));
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(makeContext(), {
      name: 'demo',
      arguments: ['world'],
      namedArguments: { mode: 'fast' },
    });
    expect(result.text).toContain('hello world mode=fast all=world $literals');
    expect(result.details).toMatchObject({
      kind: 'skill',
      skill: 'demo',
      found: true,
      background: false,
      arguments: ['world'],
      namedArguments: { mode: 'fast' },
    });
  });

  it('inline: absent arguments fields keep byte-identical text and details (back-compat)', async () => {
    const readSkill = vi.fn(async () => ({ content: 'BODY $1' }));
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(makeContext(), { name: 'demo' });
    expect(result.text).toContain('BODY $1');
    expect(result.details).not.toHaveProperty('arguments');
    expect(result.details).not.toHaveProperty('namedArguments');
  });

  it('background: arguments + namedArguments forwarded on spawn input (port substitutes)', async () => {
    const readSkill = vi.fn(async () => ({ content: 'SHOULD_NOT_INLINE' }));
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'started',
        taskId: 'task-7',
      }),
    );
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(makeContext({ spawnBackgroundSkill }), {
      name: 'demo',
      background: true,
      arguments: ['a', 'b'],
      namedArguments: { mode: 'bg' },
    });
    expect(spawnBackgroundSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'demo',
        agentName: 'alran',
        arguments: ['a', 'b'],
        namedArguments: { mode: 'bg' },
      }),
      undefined,
    );
    expect(readSkill).not.toHaveBeenCalled();
    expect(result.text).not.toContain('SHOULD_NOT_INLINE');
    expect(result.details).toMatchObject({
      background: true,
      taskId: 'task-7',
      arguments: ['a', 'b'],
      namedArguments: { mode: 'bg' },
    });
  });

  it('background: absent arguments forwarded as undefined (back-compat details)', async () => {
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'started',
        taskId: 'task-8',
      }),
    );
    const tool = new LocalSkillTool({ readSkill: vi.fn(async () => undefined) });
    const result = await tool.execute(makeContext({ spawnBackgroundSkill }), {
      name: 'demo',
      background: true,
    });
    expect(spawnBackgroundSkill).toHaveBeenCalledWith(
      expect.objectContaining({ arguments: undefined, namedArguments: undefined }),
      undefined,
    );
    expect(result.details).toMatchObject({ background: true, taskId: 'task-8' });
    expect(result.details).not.toHaveProperty('arguments');
  });
});
