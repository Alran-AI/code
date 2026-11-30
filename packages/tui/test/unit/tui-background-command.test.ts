import { describe, expect, it } from 'vitest';
import { openControlConnection } from '../../src/daemon/client.js';
import type { SessionHostSessionInfo } from '../../src/daemon/protocol.js';
import {
  formatBackgroundSessionList,
  hostedBackgroundSessionId,
  hostedBackgroundSocketPath,
  isBackgroundHosted,
  runTuiBackgroundCommand,
} from '../../src/tui/features/background/command.js';

const hostedEnv: NodeJS.ProcessEnv = {
  ALRAN_BG_HOSTED: '1',
  ALRAN_BG_SESSION_ID: 'abc123',
  ALRAN_BG_DAEMON_SOCKET: '/tmp/fixture.sock',
};

const sessions: SessionHostSessionInfo[] = [
  { id: 'abc123', label: 'my project', status: 'running', clients: 1, pid: 100, workspaceDir: '/work/demo' },
  { id: 'def456', status: 'running', clients: 0, pid: 200, workspaceDir: '/work/other' },
  { id: 'old789', label: 'done', status: 'stopped', clients: 0, exitCode: 0, workspaceDir: '/work/old' },
];

interface FakeControl {
  readonly open: typeof openControlConnection;
  readonly calls: Array<{ op: string; params?: Record<string, unknown> }>;
  readonly closed: { value: boolean };
}

function fakeControl(options: {
  readonly sessions?: readonly SessionHostSessionInfo[];
  readonly failOpen?: boolean;
  readonly failSwitch?: boolean;
}): FakeControl {
  const calls: Array<{ op: string; params?: Record<string, unknown> }> = [];
  const closed = { value: false };
  const open: FakeControl['open'] = async (connectOptions) => {
    if (options.failOpen) throw new Error('connection refused');
    if (!connectOptions.socketPath) throw new Error('missing socket');
    return {
      clientId: 'test-client',
      async request(op, params) {
        calls.push({ op, params });
        if (op === 'list') return { ok: true, sessions: options.sessions ?? [] };
        if (op === 'switch') {
          if (options.failSwitch) return { ok: false, error: 'session or client not found' };
          return { ok: true, sessionId: params?.sessionId };
        }
        return { ok: true };
      },
      close() {
        closed.value = true;
      },
    };
  };
  return { open, calls, closed };
}

function makeDeps(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly fake?: ReturnType<typeof fakeControl>;
}) {
  const appended: Array<{ text: string; kind?: 'final-summary' | 'warning' | 'error' }> = [];
  return {
    appended,
    deps: {
      append: (content: string, kind?: 'final-summary' | 'warning' | 'error') => appended.push({ text: content, kind }),
      environment: options.env,
      openControl: options.fake?.open,
    },
  };
}

describe('hosted background env helpers', () => {
  it('detects the hosted environment and its ids', () => {
    expect(isBackgroundHosted(hostedEnv)).toBe(true);
    expect(isBackgroundHosted({})).toBe(false);
    expect(hostedBackgroundSessionId(hostedEnv)).toBe('abc123');
    expect(hostedBackgroundSocketPath(hostedEnv)).toBe('/tmp/fixture.sock');
    expect(hostedBackgroundSessionId({})).toBeUndefined();
  });
});

describe('formatBackgroundSessionList', () => {
  it('marks the current session and summarises the rest', () => {
    const text = formatBackgroundSessionList(sessions, 'abc123');
    expect(text).toContain('● my project  [running · pid 100] — /work/demo · 1 attached');
    expect(text).toContain('  def456  [running · pid 200] — /work/other');
    expect(text).toContain('  done  [exited (0)] — /work/old');
    expect(text).toContain('/bg switch <session-id>');
  });

  it('handles an empty list', () => {
    expect(formatBackgroundSessionList([])).toBe('No background sessions yet.');
  });
});

describe('runTuiBackgroundCommand', () => {
  it('lists sessions by default and closes the control connection', async () => {
    const fake = fakeControl({ sessions });
    const { appended, deps } = makeDeps({ env: hostedEnv, fake });
    const disposition = await runTuiBackgroundCommand('', deps);
    expect(disposition).toBe('consumed');
    expect(fake.calls).toEqual([{ op: 'list' }]);
    expect(fake.closed.value).toBe(true);
    expect(appended.some((line) => line.text.includes('● my project'))).toBe(true);
  });

  it('switches with fromSessionId and reports the switch', async () => {
    const fake = fakeControl({ sessions });
    const { appended, deps } = makeDeps({ env: hostedEnv, fake });
    const disposition = await runTuiBackgroundCommand('switch def456', deps);
    expect(disposition).toBe('consumed');
    expect(fake.calls).toEqual([{ op: 'switch', params: { fromSessionId: 'abc123', sessionId: 'def456' } }]);
    expect(appended.some((line) => line.text.includes('Switched to def456'))).toBe(true);
  });

  it('rejects switching to the current session', async () => {
    const fake = fakeControl({ sessions });
    const { appended, deps } = makeDeps({ env: hostedEnv, fake });
    const disposition = await runTuiBackgroundCommand('switch abc123', deps);
    expect(disposition).toBe('consumed');
    expect(fake.calls).toHaveLength(0);
    expect(appended.some((line) => line.text.includes('already attached'))).toBe(true);
  });

  it('keeps a missing switch target in the composer for correction', async () => {
    const fake = fakeControl({ sessions });
    const { appended, deps } = makeDeps({ env: hostedEnv, fake });
    const disposition = await runTuiBackgroundCommand('switch', deps);
    expect(disposition).toBe('retained');
    expect(appended.some((line) => line.text.includes('Usage: /bg switch <session-id>'))).toBe(true);
  });

  it('reports unknown subcommands and keeps them', async () => {
    const fake = fakeControl({ sessions });
    const { appended, deps } = makeDeps({ env: hostedEnv, fake });
    const disposition = await runTuiBackgroundCommand('teleport', deps);
    expect(disposition).toBe('retained');
    expect(appended.some((line) => line.text.includes('Usage: /bg [list | switch <session-id>]'))).toBe(true);
  });

  it('surfaces a failed switch', async () => {
    const fake = fakeControl({ sessions, failSwitch: true });
    const { appended, deps } = makeDeps({ env: hostedEnv, fake });
    const disposition = await runTuiBackgroundCommand('switch def456', deps);
    expect(disposition).toBe('consumed');
    expect(appended.some((line) => line.text.includes('session or client not found'))).toBe(true);
  });

  it('refuses outside a hosted session', async () => {
    const fake = fakeControl({ sessions });
    const { appended, deps } = makeDeps({ env: {}, fake });
    const disposition = await runTuiBackgroundCommand('', deps);
    expect(disposition).toBe('consumed');
    expect(fake.calls).toHaveLength(0);
    expect(appended.some((line) => line.kind === 'warning' && line.text.includes('hosted Session'))).toBe(true);
  });

  it('refuses when the daemon socket is unknown', async () => {
    const fake = fakeControl({ sessions });
    const { appended, deps } = makeDeps({ env: { ALRAN_BG_HOSTED: '1' }, fake });
    const disposition = await runTuiBackgroundCommand('', deps);
    expect(disposition).toBe('consumed');
    expect(appended.some((line) => line.text.includes('not reachable'))).toBe(true);
  });

  it('surfaces a connection failure', async () => {
    const fake = fakeControl({ sessions, failOpen: true });
    const { appended, deps } = makeDeps({ env: hostedEnv, fake });
    const disposition = await runTuiBackgroundCommand('', deps);
    expect(disposition).toBe('consumed');
    expect(appended.some((line) => line.text.includes('connection refused'))).toBe(true);
  });
});
