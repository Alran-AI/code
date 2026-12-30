import type { RuntimeTool } from '@alran/agent-core/tools';
import { describe, expect, it } from 'vitest';
import { withToolOccasions } from './tool-occasions.js';

type Message = Parameters<NonNullable<RuntimeTool['offerWhen']>>[0];

const tool = (name: string, source?: RuntimeTool['source']) =>
  ({ def: { name }, ...(source ? { source } : {}) }) as unknown as RuntimeTool;
const prepared = (name: string, source?: RuntimeTool['source']) =>
  withToolOccasions([tool(name, source)])[0]!;

const user = (text: string) => ({ role: 'user', content: text, timestamp: 0 }) as Message;
const result = (toolName: string, text: string, details: unknown = {}) =>
  ({ role: 'toolResult', toolName, content: [{ type: 'text', text }], details }) as Message;

describe('tool occasions', () => {
  it('always offers the tools of everyday work', () => {
    for (const name of ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'task', 'skill']) {
      expect(prepared(name).offerWhen, name).toBeUndefined();
    }
  });

  it('offers a tool once the runtime names it', () => {
    const { offerWhen } = prepared('task_output');
    expect(offerWhen?.(user('Fix the test'))).toBe(false);
    expect(offerWhen?.(user('<x>Use task_output with each task_id</x>'))).toBe(true);
    expect(offerWhen?.(result('task', 'Started. Read it with task_output.'))).toBe(true);
    const moved = 'Still running, see task_output.';
    expect(offerWhen?.(result('bash', moved, { task_id: 'bg_1' }))).toBe(true);
  });

  it('is not misled by the content of project files', () => {
    const { offerWhen } = prepared('website_deploy');
    expect(offerWhen?.(result('read', 'call website_deploy'))).toBe(false);
    expect(offerWhen?.(result('bash', 'call website_deploy'))).toBe(false);
    expect(offerWhen?.(result('skill', 'then call website_deploy'))).toBe(true);
  });

  it('offers a group of Agents when the talk is of Agents, or one was started', () => {
    const { offerWhen } = prepared('task_spawn');
    expect(offerWhen?.(user('Rename the function'))).toBe(false);
    expect(offerWhen?.(user('Nimm dafür drei Subagents'))).toBe(true);
    const call = { type: 'toolCall', id: '1', name: 'task', arguments: {} };
    expect(offerWhen?.({ role: 'assistant', content: [call] } as unknown as Message)).toBe(true);
  });

  it('does not take the words of the harness about itself for talk of Agents', () => {
    const { offerWhen } = prepared('task_spawn');
    const context =
      '<system-reminder>\n<agent-context>\n  agent: Alran\n  agentRole: orchestrator\n</agent-context>\n</system-reminder>';
    expect(offerWhen?.(user(`${context}\n\nRename the function`))).toBe(false);
    expect(offerWhen?.(user(`${context}\n\nAsk two agents`))).toBe(true);
    expect(offerWhen?.(user('<system-reminder>Start them with task_spawn.</system-reminder>'))).toBe(true);
  });

  it('leaves tools of the user and of MCP servers alone', () => {
    expect(prepared('update_goal', 'mcp' as RuntimeTool['source']).offerWhen).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('knows commands that only read', () => {
    const { readsOnly } = prepared('bash');
    expect(readsOnly?.({ command: 'git status && ls src' })).toBe(true);
    expect(readsOnly?.({ command: 'ls > files.txt' })).toBe(false);
    expect(readsOnly?.({ command: 'npm test' })).toBe(false);
    expect(readsOnly?.({ command: 'ls', run_in_background: true })).toBe(false);
    expect(readsOnly?.({})).toBe(false);
  });
});
