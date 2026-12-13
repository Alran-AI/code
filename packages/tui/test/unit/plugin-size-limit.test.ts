import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifyPluginSelector } from '../../src/cli/plugin-git-address.js';
import type { StoreCliHost } from '../../src/cli/store-cli.js';
import {
  gitPluginEntry,
  installPluginFromGit,
  installItem,
  PLUGIN_INSTALL_MAX_BYTES,
  pluginUnpackedBytes,
} from '../../src/cli/store-cli.js';
import { readFileSync } from 'node:fs';
import { AlranStoreApplication } from '../../src/store/application.js';
import { parseStoreIndex } from '../../src/store/index-format.js';
import { StoreInstaller } from '../../src/store/installer.js';
import { createStoreTransport } from '../../src/store/transport.js';
import { createFakeRuntime, pluginFiles, writeStore } from '../helpers/store-fixtures.js';

let root: string;
let data: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'alran-plugin-size-limit-'));
  data = path.join(root, 'data');
  mkdirSync(data);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function gitBase(name: string) {
  return pluginFiles({ name, skills: [`${name}-skill`] }).map((file) => ({
    path: file.path,
    content: file.content,
  }));
}

function fakeGitHost(files: ReturnType<typeof gitBase>) {
  const runtime = createFakeRuntime(data);
  const clonePluginFromGit = vi.fn(async () => ({ files, commit: 'deadbeefcafe' }));
  const store = new AlranStoreApplication({
    dataDir: data,
    bundledSkills: async () => [],
    plugins: runtime.access,
    environment: { ALRAN_STORE_URL: 'off' },
  });
  const host: StoreCliHost = {
    store,
    width: 100,
    notify: () => undefined,
    confirm: async () => true,
    clonePluginFromGit,
  };
  return { host, clonePluginFromGit };
}

/** Pads a plugin to an exact total unpacked size with one extra file. */
function paddedTo(name: string, totalBytes: number) {
  const base = gitBase(name);
  const baseBytes = pluginUnpackedBytes(base);
  const pad = totalBytes - baseBytes;
  if (pad < 0) throw new Error(`base ${baseBytes} already exceeds ${totalBytes}`);
  return [...base, { path: 'pad.bin', content: Buffer.alloc(pad) }];
}

describe('plugin install size limit', () => {
  it('uses the same unpacked-total limit as the catalog archive reader', () => {
    expect(PLUGIN_INSTALL_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  it('computes a non-zero unpacked size from cloned files', () => {
    const files = paddedTo('sizedplug', 123_456);
    expect(pluginUnpackedBytes(files)).toBe(123_456);
    expect(pluginUnpackedBytes(files)).toBeGreaterThan(0);
  });

  it('refuses an over-limit git plugin before writing anything', async () => {
    const files = paddedTo('bigplug', PLUGIN_INSTALL_MAX_BYTES + 1);
    const { host } = fakeGitHost(files);
    await expect(
      installPluginFromGit(host, classifyPluginSelector('acme/bigplug'), {}),
    ).rejects.toMatchObject({
      name: 'StoreError',
      code: 'INSTALL_FAILED',
      message: `Plugin bigplug exceeds the 64 MiB install limit (${PLUGIN_INSTALL_MAX_BYTES + 1} bytes); refusing to install`,
    });
    expect(existsSync(path.join(data, 'plugins', 'bigplug'))).toBe(false);
    expect(existsSync(path.join(data, 'plugins'))).toBe(false);
    expect(existsSync(path.join(data, 'store'))).toBe(false);
  });

  it('installs a git plugin at exactly the limit', async () => {
    const files = paddedTo('exactplug', PLUGIN_INSTALL_MAX_BYTES);
    const { host } = fakeGitHost(files);
    const output = await installPluginFromGit(host, classifyPluginSelector('acme/exactplug'), {});
    expect(output).toContain('Installed Plugin exactplug');
    expect(existsSync(path.join(data, 'plugins', 'exactplug', 'pad.bin'))).toBe(true);
  });

  it('records the real unpacked size for a git install', async () => {
    const files = paddedTo('recplug', 100_000);
    const { host } = fakeGitHost(files);
    const output = await installPluginFromGit(host, classifyPluginSelector('acme/recplug'), { json: true });
    const document = JSON.parse(output) as Record<string, unknown>;
    expect(document).toMatchObject({ name: 'recplug', source: 'git' });
    expect(gitPluginEntry(files, 'https://github.com/acme/recplug.git').entry.archive.size).toBe(100_000);
    expect(existsSync(path.join(data, 'plugins', 'recplug'))).toBe(true);
  });

  it('routes an over-limit git address through installItem to a refusal', async () => {
    const files = paddedTo('routebig', PLUGIN_INSTALL_MAX_BYTES + 5);
    const { host } = fakeGitHost(files);
    await expect(installItem(host, 'plugin', 'acme/routebig', {})).rejects.toThrow(
      /Plugin routebig exceeds the 64 MiB install limit/u,
    );
    expect(existsSync(path.join(data, 'plugins', 'routebig'))).toBe(false);
  });

  it('still installs a small catalog plugin (regression)', async () => {
    const storeUrl = writeStore(path.join(root, 'store'), [
      { kind: 'plugin', name: 'smallcatalog', files: pluginFiles({ name: 'smallcatalog', skills: ['one'] }) },
    ]).url;
    const runtime = createFakeRuntime(data);
    const host: StoreCliHost = {
      store: new AlranStoreApplication({
        dataDir: data,
        bundledSkills: async () => [],
        plugins: runtime.access,
        environment: { ALRAN_STORE_URL: storeUrl },
      }),
      notify: () => undefined,
      confirm: async () => true,
      clonePluginFromGit: vi.fn(async () => { throw new Error('must not clone'); }),
    };
    const output = await installItem(host, 'plugin', 'smallcatalog', {});
    expect(output).toContain('Installed Plugin smallcatalog');
    expect(existsSync(path.join(data, 'plugins', 'smallcatalog'))).toBe(true);
  });

  it('refuses an over-limit catalog archive at stage time with no files written', async () => {
    // The catalog side is already bounded twice before anything is written: the index
    // validator caps `archive.size` at ARCHIVE_LIMITS.archiveBytes (so a >limit archive
    // never becomes an installable entry), and readStoreArchive caps the unpacked total
    // at the same 64 MiB during stage(). Assert the index-level refusal here; the
    // unpacked-total refusal itself is the reader's, covered by store-archive tests.
    const storeDir = path.join(root, 'bigstore');
    const files = [
      ...pluginFiles({ name: 'bigcatalog', skills: ['s'] }),
      { path: 'pad.bin', content: Buffer.alloc(PLUGIN_INSTALL_MAX_BYTES + 1) },
    ];
    const store = writeStore(storeDir, [{ kind: 'plugin', name: 'bigcatalog', files }]);
    expect(() => parseStoreIndex(readFileSync(new URL(store.url), 'utf8'), store.url)).toThrow(
      /archive\.size/u,
    );
    expect(existsSync(path.join(data, 'plugins'))).toBe(false);
  });

  it('gitPluginEntry records the real unpacked size instead of 0', () => {
    const files = paddedTo('entryplug', 55_555);
    const { entry } = gitPluginEntry(files, 'https://github.com/acme/entryplug.git');
    expect(entry.archive.size).toBe(55_555);
    expect(entry.archive.size).toBeGreaterThan(0);
  });

  it('gitPluginEntry refuses an over-limit clone', () => {
    const files = paddedTo('entrybig', PLUGIN_INSTALL_MAX_BYTES + 1);
    expect(() => gitPluginEntry(files, 'https://github.com/acme/entrybig.git')).toThrow(
      /Plugin entrybig exceeds the 64 MiB install limit/u,
    );
  });
});
