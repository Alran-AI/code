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

describe('LocalSkillTool background mode', () => {
  it('background omitted defaults to inline behavior (content returned, reader called)', async () => {
    const readSkill = vi.fn(async () => ({
      content: 'SKILL_BODY',
      location: '/skills/demo/SKILL.md',
      sourceKind: 'local',
    }));
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'not_found',
      }),
    );
    const tool = new LocalSkillTool({ readSkill });
    const ctx = makeContext({ spawnBackgroundSkill });
    const result = await tool.execute(ctx, { name: 'demo' });

    expect(readSkill).toHaveBeenCalledWith('demo', 'alran', undefined);
    expect(spawnBackgroundSkill).not.toHaveBeenCalled();
    expect(result.text).toContain('SKILL_BODY');
    expect(ctx.loadedSkills).toContain('demo');
    expect(result.details).toMatchObject({
      kind: 'skill',
      skill: 'demo',
      found: true,
      readable: true,
      background: false,
    });
  });

  it('background=false explicitly stays inline', async () => {
    const readSkill = vi.fn(async () => ({ content: 'INLINE_BODY' }));
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'started',
        taskId: 'task-99',
      }),
    );
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(
      makeContext({ spawnBackgroundSkill }),
      { name: 'demo', background: false },
    );

    expect(spawnBackgroundSkill).not.toHaveBeenCalled();
    expect(result.text).toContain('INLINE_BODY');
    expect(result.details).toMatchObject({ found: true, background: false });
  });

  it('background=true returns a task handle without inlining content and calls the port', async () => {
    const readSkill = vi.fn(async () => ({ content: 'SHOULD_NOT_APPEAR_INLINE' }));
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'started',
        taskId: 'task-42',
      }),
    );
    const tool = new LocalSkillTool({ readSkill });
    const ctx = makeContext({ spawnBackgroundSkill });
    const result = await tool.execute(ctx, { name: 'demo', background: true }, undefined);

    expect(spawnBackgroundSkill).toHaveBeenCalledTimes(1);
    expect(spawnBackgroundSkill).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'demo', agentName: 'alran' }),
      undefined,
    );
    expect(readSkill).not.toHaveBeenCalled();
    expect(result.text).toBe(
      'Skill demo started in background (task task-42). Use task_output to read its result.',
    );
    expect(result.text).not.toContain('SHOULD_NOT_APPEAR_INLINE');
    expect(result.content).toEqual([{ type: 'text', text: result.text }]);
    expect(result.details).toEqual({
      kind: 'skill',
      skill: 'demo',
      found: true,
      background: true,
      taskId: 'task-42',
    });
    expect(ctx.loadedSkills).toContain('demo');
    expect(result.isError).toBeUndefined();
  });

  it('background=true with unknown skill surfaces found:false and does not spawn a task', async () => {
    const readSkill = vi.fn(async () => undefined);
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'not_found',
      }),
    );
    const tool = new LocalSkillTool({ readSkill });
    const ctx = makeContext({ spawnBackgroundSkill });
    const result = await tool.execute(ctx, { name: 'missing', background: true });

    expect(spawnBackgroundSkill).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('Local skill not found: missing');
    expect(result.details).toMatchObject({
      kind: 'skill',
      skill: 'missing',
      found: false,
      readable: false,
      background: true,
    });
    expect(result.details).not.toHaveProperty('taskId');
    expect(ctx.loadedSkills?.has('missing')).toBe(false);
  });

  it('background=true spawn failure is a graceful tool result (no throw)', async () => {
    const readSkill = vi.fn(async () => ({ content: 'BODY' }));
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'failed',
        errorMessage: 'task runner unavailable',
      }),
    );
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(
      makeContext({ spawnBackgroundSkill }),
      { name: 'demo', background: true },
    );

    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('task runner unavailable');
    expect(result.text).toContain('demo');
    expect(result.details).toMatchObject({
      kind: 'skill',
      skill: 'demo',
      found: true,
      background: true,
      spawnError: 'task runner unavailable',
    });
    expect(result.details).not.toHaveProperty('taskId');
  });

  it('background=true port throw is caught as spawnError (no throw)', async () => {
    const readSkill = vi.fn(async () => ({ content: 'BODY' }));
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => {
        throw new Error('boom');
      },
    );
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(
      makeContext({ spawnBackgroundSkill }),
      { name: 'demo', background: true },
    );

    expect(result.details).toMatchObject({ found: true, background: true, spawnError: 'boom' });
    expect(result.text).toContain('boom');
  });

  it('background=true without a spawn port reports the missing wiring instead of inlining', async () => {
    const readSkill = vi.fn(async () => ({ content: 'INLINE_BODY' }));
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(makeContext(), { name: 'demo', background: true });

    expect(readSkill).not.toHaveBeenCalled();
    expect(result.text).toContain('background');
    expect(result.details).toMatchObject({
      kind: 'skill',
      skill: 'demo',
      found: true,
      background: true,
    });
    expect(result.details?.spawnError).toEqual(expect.stringContaining('spawnBackgroundSkill'));
    expect(result.details).not.toHaveProperty('taskId');
  });

  it('aborted signal throws before any read or spawn (existing behavior)', async () => {
    const readSkill = vi.fn(async () => ({ content: 'BODY' }));
    const spawnBackgroundSkill = vi.fn(
      async (_input: LocalSkillBackgroundSpawnInput): Promise<LocalSkillBackgroundSpawnResult> => ({
        status: 'started',
        taskId: 'task-1',
      }),
    );
    const tool = new LocalSkillTool({ readSkill });
    const controller = new AbortController();
    controller.abort();

    await expect(
      tool.execute(
        makeContext({ spawnBackgroundSkill }),
        { name: 'demo', background: true },
        controller.signal,
      ),
    ).rejects.toThrow('Operation aborted');
    expect(readSkill).not.toHaveBeenCalled();
    expect(spawnBackgroundSkill).not.toHaveBeenCalled();

    await expect(
      tool.execute(makeContext({ spawnBackgroundSkill }), { name: 'demo' }, controller.signal),
    ).rejects.toThrow('Operation aborted');
  });

  it('inline unknown skill still returns found:false (unchanged)', async () => {
    const readSkill = vi.fn(async () => undefined);
    const tool = new LocalSkillTool({ readSkill });
    const result = await tool.execute(makeContext(), { name: 'nope' });

    expect(result.text).toBe('Local skill not found: nope');
    expect(result.details).toEqual({
      kind: 'skill',
      skill: 'nope',
      found: false,
      readable: false,
      owner: 'desktop',
      background: false,
    });
  });
});
