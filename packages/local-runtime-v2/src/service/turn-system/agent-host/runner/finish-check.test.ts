import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeTool } from '@alran/agent-core/tools';
import { fileKnowledgeOf } from '@alran/agent-tools/desktop';
import { describe, expect, it } from 'vitest';
import { createFinishCheck, FINISH_CHECK_CUSTOM_TYPE } from './finish-check.js';

const tool = (name: string) => ({ def: { name } }) as unknown as RuntimeTool;
const TOOLS = ['read', 'write', 'edit', 'bash', 'task', 'browser'].map((name) => tool(name));

function turn(workspaceDir = '/work/app', tools: readonly RuntimeTool[] = TOOLS, sessionId = 's') {
  const check = createFinishCheck({ sessionId, workspaceDir, tools });
  const said: { content: string; customType: string }[] = [];
  let queued = false;
  const agent = {
    hasQueuedMessages: () => queued,
    followUp: (message: never) => said.push(message),
  };
  const call = async (
    name: string,
    args: Record<string, unknown>,
    outcome: { isError?: boolean; details?: Record<string, unknown> } = {},
  ) => {
    await check?.afterToolCallHook[0]!({
      toolCall: { type: 'toolCall', id: '1', name, arguments: args },
      args,
      result: { content: [], details: outcome.details ?? {} },
      isError: outcome.isError ?? false,
    } as never);
  };
  const finish = async (
    options: { calls?: boolean; stopReason?: string; blocked?: boolean; aborted?: boolean } = {},
  ) => {
    await check?.onStepEndHook[0]!({
      agent,
      message: {
        role: 'assistant',
        stopReason: options.stopReason ?? 'stop',
        content: options.calls ? [{ type: 'toolCall' }] : [{ type: 'text', text: 'Done.' }],
      },
      toolResults: [],
      signal: options.aborted ? AbortSignal.abort() : new AbortController().signal,
      blockedToolCalls: options.blocked ? [{ toolCallId: '1', blockedBy: 'permission' }] : [],
    } as never);
    return said.length;
  };
  return {
    said,
    finish,
    call,
    edit: (file: string) => call('edit', { file_path: file }),
    bash: (command: string, outcome = {}) => call('bash', { command }, outcome),
    queue: () => {
      queued = true;
    },
  };
}

describe('finish check', () => {
  it('asks once when code was changed and nothing ran', async () => {
    const { edit, finish, said } = turn();
    await edit('src/a.js');
    expect(await finish()).toBe(1);
    expect(said[0]).toMatchObject({ role: 'custom', customType: FINISH_CHECK_CUSTOM_TYPE, display: false });
    expect(said[0]?.content).toContain('You changed src/a.js, and no program has run since.');
    await edit('src/b.js');
    expect(await finish()).toBe(1);
  });

  it('counts only what ran after the last change', async () => {
    const { edit, bash, finish } = turn();
    await bash('npm test');
    await edit('src/a.js');
    expect(await finish({ calls: true })).toBe(0);
    await bash('npm test', { isError: true });
    expect(await finish()).toBe(0);
    await edit('src/a.js');
    expect(await finish()).toBe(1);
  });

  it('does not take looking at files for a check', async () => {
    const { edit, bash, finish } = turn();
    await edit('src/a.js');
    await bash('ls -la && cat src/a.js && git diff');
    expect(await finish()).toBe(1);
  });

  it('sees changes by a command, and a check in the same command', async () => {
    const changed = turn();
    await changed.bash("sed -i 's/a/b/' src/a.js");
    expect(await changed.finish()).toBe(1);
    const checked = turn();
    await checked.bash("cat > src/a.js <<'EOF'\nx\nEOF\nnode --check src/a.js");
    expect(await checked.finish()).toBe(0);
  });

  it('stays silent for documents, questions, and files outside the project', async () => {
    const { edit, bash, finish } = turn();
    expect(await finish()).toBe(0);
    await edit('README.md');
    await edit('/work/app/docs/guide.mdx');
    await edit('/tmp/helper.py');
    await bash('echo "x" >> CHANGELOG.md');
    expect(await finish()).toBe(0);
  });

  it('ignores an edit that failed', async () => {
    const { call, finish } = turn();
    await call('edit', { file_path: 'src/a.js' }, { isError: true });
    expect(await finish()).toBe(0);
  });

  it.each([
    ['browser', {}],
    ['mcp__playwright__open', {}],
    ['mcp__chrome-devtools__take_snapshot', {}],
    ['mcp__ide__run_tests', {}],
    ['task', { agent_name: 'verifier' }],
  ] as const)('accepts a check by a tool: %s', async (name, args) => {
    const passed = turn();
    await passed.edit('src/a.js');
    await passed.call(name, args);
    expect(await passed.finish()).toBe(0);
    const failed = turn();
    await failed.edit('src/a.js');
    await failed.call(name, args, { isError: true });
    expect(await failed.finish()).toBe(1);
  });

  it.each([
    ['mcp__github__create_issue', {}],
    ['mcp__slack__send_message', {}],
    ['mcp__docs__search', {}],
    ['mcp__ci__list_builds', {}],
    ['web_search', {}],
    ['task', { agent_name: 'explore' }],
  ] as const)('does not take an unrelated tool for a check: %s', async (name, args) => {
    const { edit, call, finish } = turn();
    await edit('src/a.js');
    await call(name, args);
    expect(await finish()).toBe(1);
  });

  it('asks when another branch was put in place after the check', async () => {
    const { edit, bash, finish } = turn();
    await edit('src/a.js');
    await bash('npm test');
    await bash('git switch feature');
    expect(await finish()).toBe(1);
  });

  it('does not insist when the user refused a command, stopped the turn, or more is to come', async () => {
    const refused = turn();
    await refused.edit('src/a.js');
    expect(await refused.finish({ calls: true, blocked: true })).toBe(0);
    expect(await refused.finish()).toBe(0);
    const stopped = turn();
    await stopped.edit('src/a.js');
    expect(await stopped.finish({ aborted: true })).toBe(0);
    expect(await stopped.finish({ stopReason: 'error' })).toBe(0);
    const busy = turn();
    await busy.edit('src/a.js');
    busy.queue();
    expect(await busy.finish()).toBe(0);
  });

  it('is absent for an Agent that cannot run anything', () => {
    expect(
      createFinishCheck({ sessionId: 's', workspaceDir: '/w', tools: [tool('edit')] }),
    ).toBeUndefined();
  });

  it('lets write know what a command printed in full or created', async () => {
    const root = await mkdtemp(join(tmpdir(), 'finish-check-'));
    try {
      await writeFile(join(root, 'a.js'), 'shown');
      await writeFile(join(root, 'b.js'), 'shortened');
      await writeFile(join(root, 'c.js'), 'made');
      const { bash } = turn(root, TOOLS, root);
      await bash('cat a.js');
      await bash('cat b.js', { details: { truncation: { truncated: true } } });
      await bash("cat > c.js <<'EOF'\nmade\nEOF");
      const knows = (name: string) => fileKnowledgeOf(root).knowsAll(join(root, name));
      expect([await knows('a.js'), await knows('b.js'), await knows('c.js')]).toEqual([true, false, true]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
