/**
 * A throwaway Alran installation for tests: its own data dir and workspace, one
 * custom provider pointing at the mock model, and no network besides it.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
export const builtCli = process.env.ALRAN_TEST_CLI ?? path.join(root, 'dist/cli.js');

export async function createSandbox(mock, { cli = builtCli } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'alran-web-test-'));
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'demo-project');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, 'README.md'), '# Demo project\n\nA workspace for tests.\n');
  const env = {
    ...process.env,
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    NO_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    all_proxy: '',
    no_proxy: '',
    ALRAN_DATA_DIR: dataDir,
    ALRAN_PROVIDER_API_KEY: 'fixture-only-key',
    // The list of processes, and stopping them, is limited to this sandbox's own.
    ALRAN_WEB_PROCESS_SCOPE: 'data-dir',
    NODE_OPTIONS: `--import=${new URL('./loopback-only.mjs', import.meta.url).href}`,
  };
  delete env.ALRAN_WEB_PORT;
  delete env.ALRAN_WEB_HOST;
  const alran = (args, options = {}) =>
    promisify(execFile)(process.execPath, [cli, ...args], {
      cwd: options.cwd ?? workspace,
      env,
      timeout: options.timeout ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  await alran([
    'provider', 'add',
    '--name', 'Mock',
    '--base-url', mock.url,
    '--api-format', 'openai-completions',
    '--model', 'fixture-model',
    '--model', 'second-model',
    '--context-limit', '200000',
    '--output-limit', '4096',
    '--use',
  ]);
  return {
    dir,
    dataDir,
    workspace,
    env,
    cli,
    alran,
    remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }),
  };
}
