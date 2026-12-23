import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { agentReport, hostAgent, isolation, type AgentJob, type Isolation } from '../../src/node/index.js';
import { endpoint, json, said, used } from './fake-endpoint.js';
import { tempDir } from './helpers.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-alran.mjs', import.meta.url));

async function host(
  prompt: { script: string; ask?: boolean; exit?: number },
  more: Partial<AgentJob> = {},
  kind: Isolation = isolation(),
  status = 200,
) {
  const dir = more.dir ?? tempDir();
  const { baseURL, seen } = await endpoint((response) => json(response, status, said('ok', used(10, 5, 0.01))));
  const result = await hostAgent(
    {
      dir,
      access: 'write',
      system: 's',
      prompt: JSON.stringify(prompt),
      model: { role: 'worker', model: 'm', endpoint: 'e' },
      timeoutMs: 20_000,
      maxSteps: 5,
      ...more,
    },
    {
      alran: [process.execPath, FAKE],
      upstream: () => ({ baseURL, apiKey: 'the-key', model: 'm' }),
      isolation: kind,
      patienceMs: 0,
    },
  );
  const said_ = result.text ? (JSON.parse(result.text) as { output: string; args: string[]; env: string[] }) : undefined;
  return { result, said: said_, dir, seen };
}

describe('the agent host', () => {
  it.each(['none', isolation()] as const)('runs an agent and returns what it said and used (%s)', async (kind) => {
    const { result, said: answer, dir, seen } = await host({ script: 'echo made > file; pwd' }, {}, kind);
    expect(result).toMatchObject({ end: 'done', isolation: kind, usage: { usd: 0.01, tokens: 15, requests: 1 } });
    expect(answer?.output).toBe(`${dir}\n`);
    expect(existsSync(path.join(dir, 'file'))).toBe(true);
    expect(seen[0]?.headers.authorization).toBe('Bearer the-key');
    expect(answer?.args[answer.args.indexOf('--permission') + 1]).toBe(kind === 'none' ? 'smart' : 'full');
    expect(agentReport(result).outcome.status).toBe('ok');
  });

  it('keeps the environment of the user out of the agent', async () => {
    process.env.ULTRA_TEST_TOKEN = 'secret';
    try {
      const { said: answer } = await host({ script: 'true' });
      expect(answer?.env).toContain('PATH');
      expect(answer?.env).toContain('ALRAN_LINK_OFF');
      expect(answer?.env).not.toContain('ULTRA_TEST_TOKEN');
    } finally {
      delete process.env.ULTRA_TEST_TOKEN;
    }
  });

  it.runIf(isolation() === 'bwrap')('shows an agent nothing of other projects', async () => {
    const other = fileURLToPath(new URL('../../../../pnpm-workspace.yaml', import.meta.url));
    expect(existsSync(other)).toBe(true);
    const { said: answer } = await host({ script: `cat ${other} >/dev/null 2>&1 && echo seen || echo hidden; node --version >/dev/null && echo tools` });
    expect(answer?.output).toBe('hidden\ntools\n');
  });

  it('treats limits as an end and trouble of the endpoint as weather', async () => {
    expect((await host({ script: 'true', exit: 7 })).result.end).toBe('steps');
    const capped = await host({ script: 'true' }, { cap: { usd: 0, tokens: 0, requests: 0 } });
    expect(capped.result.end).toBe('budget');
    expect(agentReport(capped.result).outcome.status).toBe('ok');
    const status = async (code: number) =>
      agentReport((await host({ script: 'true' }, {}, isolation(), code)).result).outcome.status;
    expect([await status(429), await status(503), await status(401)]).toEqual(['throttled', 'outage', 'unusable']);
    const broken = await host({ script: 'true', ask: false, exit: 70 });
    expect(agentReport(broken.result).outcome.status).toBe('failed');
  });
});

describe.runIf(isolation() === 'bwrap')('the box', () => {
  it('lets nothing out, and shows nothing it should not', async () => {
    const outside = tempDir();
    const hidden = path.join(tempDir(), 'judge');
    mkdirSync(hidden);
    writeFileSync(path.join(hidden, 'check'), 'the hidden check');
    const script = [
      `echo x > ${outside}/x; echo x > /etc/ultra-x`,
      `cat ${hidden}/check`,
      'ls -A ~ | grep -E "^.(ssh|aws|netrc|npmrc)$"; ls /run',
      'timeout 3 bash -c "</dev/tcp/1.1.1.1/53" && echo NETWORK',
      'echo end',
    ].join('; ');
    const { said: answer } = await host({ script }, { hidden: [hidden] });
    expect(answer?.output).toMatch(/end/u);
    expect(answer?.output).not.toMatch(/the hidden check|NETWORK/u);
    expect(existsSync(path.join(outside, 'x'))).toBe(false);
    expect(existsSync('/etc/ultra-x')).toBe(false);
  });

  it('gives a reader no way to write', async () => {
    const { said: answer, dir } = await host({ script: 'echo x > x || echo refused' }, { access: 'read' });
    expect(answer?.output).toContain('refused');
    expect(existsSync(path.join(dir, 'x'))).toBe(false);
  });
});
