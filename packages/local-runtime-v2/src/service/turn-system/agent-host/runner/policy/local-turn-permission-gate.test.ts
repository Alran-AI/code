import { describe, expect, it, vi } from 'vitest';
import {
  LocalTurnPermissionGate,
  type LocalTurnPermissionApprovalOwner,
} from './local-turn-permission-gate.js';

function gate(request: LocalTurnPermissionApprovalOwner['request'], isSideSession = false) {
  const info = vi.fn();
  const permissions = new LocalTurnPermissionGate({
    decisions: { check: async () => ({ behavior: 'ask', reason: 'not on the list' }) },
    approval: { request },
    enforceBuiltinTools: true,
    logger: { info } as never,
    sideSessions: { isSideSession: async () => isSideSession },
  });
  const call = (name: string, args: Record<string, unknown>) =>
    permissions.beforeToolCall({
      sessionId: 's',
      turnId: 't',
      agentName: 'alran',
      model: 'm',
      toolContext: {
        toolCall: { type: 'toolCall', id: '1', name, arguments: args },
        args,
        assistantMessage: { role: 'assistant', content: [] },
        context: { messages: [], tools: [] },
      } as never,
    });
  return { call, info };
}

const nobody = async () => {
  throw Object.assign(new Error('no prompt'), { code: 'PERMISSION_PROMPT_UNAVAILABLE' });
};

describe('LocalTurnPermissionGate without anybody to ask', () => {
  it('refuses the call as a permission matter and says what still works', async () => {
    const { call, info } = gate(nobody);
    const refused = await call('bash', { command: 'node a.js' });
    expect(refused).toMatchObject({ block: true, blockedBy: 'permission' });
    expect(refused?.reason).toContain('nobody can give it in this run');
    expect(refused?.reason).toContain("the project's own test or build script");
    expect(refused?.reason).not.toContain('no prompt');
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ gate_result: 'blocked', decision_source: 'no_approver' }),
      'permission.enforcement',
    );
  });

  it('does the same in a side session, and keeps shell advice to the shell', async () => {
    const { call } = gate(nobody, true);
    const refused = await call('write', { path: 'a.js', content: '' });
    expect(refused).toMatchObject({ block: true, blockedBy: 'permission' });
    expect(refused?.reason).not.toContain('build script');
  });

  it('still reports a broken approval owner as an error', async () => {
    const { call } = gate(async () => {
      throw new Error('store is gone');
    });
    await expect(call('bash', { command: 'node a.js' })).rejects.toThrow('store is gone');
  });

  it('lets an approved call through and blocks a denied one', async () => {
    expect(await gate(async () => 'allowOnce').call('bash', { command: 'x' })).toBeUndefined();
    const denied = await gate(async () => 'deny').call('bash', { command: 'x' });
    expect(denied?.reason).toContain('denied by user');
  });
});
