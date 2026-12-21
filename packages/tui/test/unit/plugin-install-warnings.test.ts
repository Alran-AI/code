import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installItem } from '../../src/cli/store-cli.js';
import type { StoreCliHost } from '../../src/cli/store-cli.js';
import { StoreError, type StoreItem } from '../../src/store/contract.js';
import { createFakeRuntime, writeStore } from '../helpers/store-fixtures.js';

let root: string;
let data: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'alran-plugin-install-warnings-'));
  data = path.join(root, 'data');
  mkdirSync(data);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function failingHost(item: StoreItem, failure: Error) {
  const notes: string[] = [];
  const store = {
    catalog: vi.fn(async () => ({ plugins: [item], sources: [] })),
    resolve: vi.fn(() => item),
    stage: vi.fn(async () => {
      throw failure;
    }),
    commit: vi.fn(),
  };
  const host = {
    store,
    notify: (text: string) => notes.push(text),
    confirm: async () => undefined,
  } as unknown as StoreCliHost;
  return { host, notes, store };
}

function pluginItem(origin: string): StoreItem {
  return {
    id: `plugin:orgplug@${origin}`,
    kind: 'plugin',
    name: 'orgplug',
    displayName: 'Org Plug',
    description: 'An organization-provisioned Plugin.',
    origin,
    version: '1.0.0',
    installed: false,
    enabled: false,
    updateAvailable: false,
    summary: 'organization-provisioned Plugin',
  };
}

describe('installItem failure surfacing', () => {
  it('warns naming the plugin and reason when an org/official install fails, preserving the error', async () => {
    const failure = new StoreError('INSTALL_FAILED', 'organization store unreachable');
    const { host, notes } = failingHost(pluginItem('official'), failure);

    await expect(installItem(host, 'plugin', 'orgplug', {})).rejects.toBe(failure);

    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('warning');
    expect(notes[0]).toContain('orgplug');
    expect(notes[0]).toContain('organization store unreachable');
    expect(process.exitCode).toBeUndefined();
  });

  it('also warns for a managed custom-store origin', async () => {
    const failure = new StoreError('INSTALL_FAILED', 'archive digest mismatch');
    const { host, notes } = failingHost(pluginItem('acme-managed'), failure);

    await expect(installItem(host, 'plugin', 'orgplug', {})).rejects.toBe(failure);

    expect(notes.some((note) => note.includes('orgplug') && note.includes('archive digest mismatch'))).toBe(true);
  });

  it('stays quiet through `notify` for a plain user store failure (the error still fails loudly)', async () => {
    const failure = new StoreError('INSTALL_FAILED', 'network down');
    const { host, notes } = failingHost(pluginItem('personal'), failure);

    await expect(installItem(host, 'plugin', 'orgplug', {})).rejects.toBe(failure);

    expect(notes).toEqual([]);
  });

  it('warns on the git-clone failure path and preserves the wrapped error', async () => {
    const notes: string[] = [];
    const runtime = createFakeRuntime(data);
    const storeUrl = writeStore(path.join(root, 'store'), []).url;
    const { AlranStoreApplication } = await import('../../src/store/application.js');
    const host: StoreCliHost = {
      store: new AlranStoreApplication({
        dataDir: data,
        bundledSkills: async () => [],
        plugins: runtime.access,
        environment: { ALRAN_STORE_URL: storeUrl },
      }),
      notify: (text) => notes.push(text),
      confirm: async () => undefined,
      clonePluginFromGit: async () => {
        throw new Error('repository not found');
      },
    };

    await expect(installItem(host, 'plugin', 'acme/goneplug', {})).rejects.toThrow(
      /Could not install a Plugin from https:\/\/github\.com\/acme\/goneplug\.git: repository not found/u,
    );

    expect(notes.some((note) => note.includes('goneplug') && note.includes('repository not found'))).toBe(true);
  });
});
