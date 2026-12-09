import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runAlranPluginCommand } from '../../src/cli/plugin-command.js';
import { classifyPluginSelector, PluginSelectorUsageError } from '../../src/cli/plugin-git-address.js';
import type { StoreCliHost } from '../../src/cli/store-cli.js';
import {
  installPluginFromGit,
  installItem,
} from '../../src/cli/store-cli.js';
import type { AlranPluginCliRequest } from '../../src/plugin/contract.js';
import { AlranStoreApplication } from '../../src/store/application.js';
import { pluginGitAddressArgument } from '../../src/tui/commands/plugin-autocomplete.js';
import { createFakeRuntime, pluginFiles, writeStore } from '../helpers/store-fixtures.js';

let root: string;
let data: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'alran-plugin-git-install-'));
  data = path.join(root, 'data');
  mkdirSync(data);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function gitFiles(name: string) {
  return pluginFiles({ name, skills: [`${name}-skill`] }).map((file) => ({
    path: file.path,
    content: file.content,
  }));
}

function fakeGitHost(
  files: ReturnType<typeof gitFiles>,
  answer?: boolean,
) {
  const runtime = createFakeRuntime(data);
  const notes: string[] = [];
  const questions: string[] = [];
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
    notify: (text) => notes.push(text),
    confirm: async (question) => {
      questions.push(question);
      return answer;
    },
    clonePluginFromGit,
  };
  return { host, notes, questions, clonePluginFromGit, runtime };
}

const pluginCommand = (
  request: AlranPluginCliRequest,
  host: StoreCliHost,
  runtime = createFakeRuntime(data),
) =>
  runAlranPluginCommand({
    version: 'test',
    request,
    dataDir: data,
    createHost: () => host,
    createContext: async () => ({
      application: {
        catalog: vi.fn(async () => {
          throw new Error('a git install must not consult the Runtime catalog');
        }),
        install: vi.fn(async () => {
          throw new Error('a git install must not go through the Runtime catalog');
        }),
        remove: vi.fn(),
        setEnabled: vi.fn(),
        refresh: vi.fn(async () => undefined),
      },
      access: runtime.access,
      dataDir,
      shutdown: async () => undefined,
    }),
  });

describe('alran plugin install <git-address>', () => {
  it('installs from a github shorthand through the Store commit seam, bypassing the catalog', async () => {
    const { host, notes, clonePluginFromGit } = fakeGitHost(gitFiles('gitplug'));
    const output = await pluginCommand({ action: 'add', selector: 'acme/gitplug' }, host);
    expect(clonePluginFromGit).toHaveBeenCalledTimes(1);
    expect(clonePluginFromGit.mock.calls[0]?.[0]).toMatchObject({
      kind: 'github-shorthand',
      gitUrl: 'https://github.com/acme/gitplug.git',
    });
    expect(output).toContain('Installed Plugin gitplug@git-github-com');
    expect(output).toContain('https://github.com/acme/gitplug.git');
    expect(notes.join('\n')).toContain('installing Plugin from https://github.com/acme/gitplug.git');
    expect(existsSync(path.join(data, 'plugins', 'gitplug', '.alran-plugin', 'plugin.json'))).toBe(true);
  });

  it('installs from a git@ address with a #ref fragment', async () => {
    const { host, clonePluginFromGit } = fakeGitHost(gitFiles('sshplug'));
    const output = await pluginCommand(
      { action: 'add', selector: 'git@gitlab.example.com:acme/sshplug#v2.0.0' },
      host,
    );
    expect(clonePluginFromGit.mock.calls[0]?.[0]).toMatchObject({
      kind: 'git-ssh',
      gitUrl: 'git@gitlab.example.com:acme/sshplug.git',
      ref: 'v2.0.0',
    });
    expect(output).toContain('Installed Plugin sshplug@git-gitlab-example-com');
    expect(existsSync(path.join(data, 'plugins', 'sshplug'))).toBe(true);
  });

  it('honors --json and reports the git source', async () => {
    const { host } = fakeGitHost(gitFiles('jsonplug'));
    const output = await installPluginFromGit(
      host,
      classifyPluginSelector('https://github.com/acme/jsonplug'),
      { json: true },
    );
    const document = JSON.parse(output) as Record<string, unknown>;
    expect(document).toMatchObject({
      name: 'jsonplug',
      source: 'git',
      gitUrl: 'https://github.com/acme/jsonplug.git',
      commit: 'deadbeefcafe',
      changed: true,
    });
  });

  it('asks for consent like a catalog install, and --yes approves', async () => {
    const files = pluginFiles({
      name: 'runnerplug',
      skills: ['r'],
      mcp: { search: { type: 'stdio', command: 'npx', args: ['-y', 'search-mcp'] } },
    }).map((file) => ({ path: file.path, content: file.content }));

    const silent = fakeGitHost(files);
    await expect(
      installPluginFromGit(silent.host, classifyPluginSelector('acme/runnerplug'), {}),
    ).rejects.toThrow(/run again with --yes/u);
    expect(existsSync(path.join(data, 'plugins', 'runnerplug'))).toBe(false);

    const approved = fakeGitHost(files);
    const output = await installPluginFromGit(
      approved.host,
      classifyPluginSelector('acme/runnerplug'),
      { yes: true },
    );
    expect(output).toContain('Installed Plugin runnerplug');
    expect(approved.questions).toEqual([]);
    expect(existsSync(path.join(data, 'plugins', 'runnerplug'))).toBe(true);
  });

  it('refuses a repository that is not a Plugin, with an actionable error', async () => {
    const { host } = fakeGitHost([{ path: 'README.md', content: Buffer.from('# nope\n') }]);
    await expect(
      installPluginFromGit(host, classifyPluginSelector('acme/notaplugin'), {}),
    ).rejects.toThrow(/not an installable Plugin/u);
  });

  it('reports a clone failure without a stack dump', async () => {
    const { host } = fakeGitHost(gitFiles('gone'));
    host.clonePluginFromGit = async () => {
      throw new Error('repository not found');
    };
    await expect(
      installPluginFromGit(host, classifyPluginSelector('acme/gone'), {}),
    ).rejects.toThrow(/Could not install a Plugin from https:\/\/github\.com\/acme\/gone\.git: repository not found/u);
  });

  it('installItem routes a git address and leaves catalog selectors on the catalog path', async () => {
    const storeUrl = writeStore(path.join(root, 'store'), [
      { kind: 'plugin', name: 'catalogplug', files: pluginFiles({ name: 'catalogplug', skills: ['one'] }) },
    ]).url;
    const runtime = createFakeRuntime(data);
    const clonePluginFromGit = vi.fn(async () => ({ files: gitFiles('directplug') }));
    const host: StoreCliHost = {
      store: new AlranStoreApplication({
        dataDir: data,
        bundledSkills: async () => [],
        plugins: runtime.access,
        environment: { ALRAN_STORE_URL: storeUrl },
      }),
      notify: () => undefined,
      confirm: async () => undefined,
      clonePluginFromGit,
    };

    const fromGit = await installItem(host, 'plugin', 'acme/directplug', {});
    expect(fromGit).toContain('Installed Plugin directplug');
    expect(clonePluginFromGit).toHaveBeenCalledTimes(1);

    const fromCatalog = await installItem(host, 'plugin', 'catalogplug', {});
    expect(fromCatalog).toContain('Installed Plugin catalogplug');
    expect(clonePluginFromGit).toHaveBeenCalledTimes(1);
  });
});

describe('invalid selectors are a usage error (exit code 2)', () => {
  it('plugin install rejects them before any Runtime starts', async () => {
    let contextCreated = false;
    const { host } = fakeGitHost(gitFiles('never'));
    const attempt = runAlranPluginCommand({
      version: 'test',
      request: { action: 'add', selector: 'acme/repo; rm -rf /' },
      dataDir: data,
      createHost: () => host,
      createContext: async () => {
        contextCreated = true;
        throw new Error('must not start a Runtime');
      },
    });
    await expect(attempt).rejects.toMatchObject({
      name: 'PluginSelectorUsageError',
      exitCode: 2,
    });
    await expect(attempt).rejects.toBeInstanceOf(PluginSelectorUsageError);
    expect(contextCreated).toBe(false);
    expect(host.clonePluginFromGit).not.toHaveBeenCalled();
  });

  it('installItem rejects them too', async () => {
    const { host } = fakeGitHost(gitFiles('never'));
    await expect(installItem(host, 'plugin', '-evil', {})).rejects.toMatchObject({ exitCode: 2 });
    expect(host.clonePluginFromGit).not.toHaveBeenCalled();
  });

  it('the CLI handler sets exit code 2 for a usage error', async () => {
    const previous = process.exitCode;
    try {
      const { host } = fakeGitHost(gitFiles('never'));
      await expect(
        pluginCommand({ action: 'add', selector: 'bad;selector' }, host),
      ).rejects.toMatchObject({ exitCode: 2 });
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = previous;
    }
  });
});

describe('/plugin argument classification (TUI helper)', () => {
  it('recognizes git addresses and leaves catalog filters alone', () => {
    expect(pluginGitAddressArgument(['/plugin install owner/repo'])).toBe('https://github.com/owner/repo.git');
    expect(pluginGitAddressArgument(['/plugin git@github.com:owner/repo#v1'])).toBe('git@github.com:owner/repo.git');
    expect(pluginGitAddressArgument(['/plugin playbooks'])).toBeUndefined();
    expect(pluginGitAddressArgument(['/plugin'])).toBeUndefined();
    expect(pluginGitAddressArgument(['just a prompt'])).toBeUndefined();
  });
});
