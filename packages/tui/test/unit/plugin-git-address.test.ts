import { describe, expect, it } from 'vitest';

import {
  classifyPluginSelector,
  isGitPluginSelector,
  PLUGIN_SELECTOR_USAGE,
  PluginSelectorUsageError,
} from '../../src/cli/plugin-git-address.js';

describe('classifyPluginSelector', () => {
  const cases: ReadonlyArray<{
    readonly input: string;
    readonly kind: string;
    readonly gitUrl?: string;
    readonly ref?: string;
  }> = [
    // git-ssh
    { input: 'git@github.com:owner/repo', kind: 'git-ssh', gitUrl: 'git@github.com:owner/repo.git' },
    { input: 'git@github.com:owner/repo.git', kind: 'git-ssh', gitUrl: 'git@github.com:owner/repo.git' },
    { input: 'git@gitlab.example.com:acme/widgets#v1.2.0', kind: 'git-ssh', gitUrl: 'git@gitlab.example.com:acme/widgets.git', ref: 'v1.2.0' },
    { input: 'git@github.com:owner/repo.git#feat/x', kind: 'git-ssh', gitUrl: 'git@github.com:owner/repo.git', ref: 'feat/x' },
    // git-https
    { input: 'https://github.com/owner/repo', kind: 'git-https', gitUrl: 'https://github.com/owner/repo.git' },
    { input: 'https://github.com/owner/repo.git', kind: 'git-https', gitUrl: 'https://github.com/owner/repo.git' },
    { input: 'https://example.com/group/sub/repo.git#v2', kind: 'git-https', gitUrl: 'https://example.com/group/sub/repo.git', ref: 'v2' },
    { input: 'https://github.com/owner/repo#main', kind: 'git-https', gitUrl: 'https://github.com/owner/repo.git', ref: 'main' },
    // github shorthand
    { input: 'owner/repo', kind: 'github-shorthand', gitUrl: 'https://github.com/owner/repo.git' },
    { input: 'owner/repo.git', kind: 'github-shorthand', gitUrl: 'https://github.com/owner/repo.git' },
    { input: 'ottili-ai/plugins#release-1', kind: 'github-shorthand', gitUrl: 'https://github.com/ottili-ai/plugins.git', ref: 'release-1' },
    { input: 'a/b', kind: 'github-shorthand', gitUrl: 'https://github.com/a/b.git' },
    // catalog
    { input: 'playbooks', kind: 'catalog' },
    { input: 'playbooks@ottili', kind: 'catalog' },
    { input: 'playbooks@official', kind: 'catalog' },
    { input: 'playbooks@local', kind: 'catalog' },
    { input: 'my-plugin@my-store', kind: 'catalog' },
    // invalid: empty / whitespace / controls / metachars / leading dash
    { input: '', kind: 'invalid' },
    { input: '   ', kind: 'invalid' },
    { input: '-owner/repo', kind: 'invalid' },
    { input: '--upload-pack=touch', kind: 'invalid' },
    { input: 'owner/repo; rm -rf /', kind: 'invalid' },
    { input: 'owner/repo$(id)', kind: 'invalid' },
    { input: 'owner/repo`id`', kind: 'invalid' },
    { input: "owner/repo'x", kind: 'invalid' },
    { input: 'owner/repo\\x', kind: 'invalid' },
    { input: 'owner/repo#', kind: 'invalid' },
    { input: 'owner/repo#bad..ref', kind: 'invalid' },
    { input: 'owner/repo#a#b', kind: 'invalid' },
    { input: 'owner/repo\nbranch', kind: 'invalid' },
    { input: '../repo', kind: 'invalid' },
    { input: 'owner/../repo', kind: 'invalid' },
    { input: 'owner/', kind: 'invalid' },
    { input: '/repo', kind: 'invalid' },
    { input: 'a/b/c', kind: 'invalid' },
    { input: 'git@github.com:owner', kind: 'invalid' },
    { input: 'git@github.com:/repo', kind: 'invalid' },
    { input: 'https://github.com/owner', kind: 'invalid' },
    { input: 'https://github.com/owner/repo?x=1', kind: 'invalid' },
    { input: 'http://github.com/owner/repo', kind: 'invalid' },
    { input: 'ssh://git@github.com/owner/repo', kind: 'invalid' },
    { input: 'playbooks#main', kind: 'invalid' },
    { input: 'owner/repo name', kind: 'invalid' },
  ];

  it.each(cases)('$input -> $kind', ({ input, kind, gitUrl, ref }) => {
    const classified = classifyPluginSelector(input);
    expect(classified.kind).toBe(kind);
    if (gitUrl !== undefined) expect(classified.gitUrl).toBe(gitUrl);
    if (ref !== undefined) expect(classified.ref).toBe(ref);
    if (kind === 'catalog' || kind === 'invalid') {
      expect(classified.gitUrl).toBeUndefined();
      expect(isGitPluginSelector(classified)).toBe(false);
    } else {
      expect(isGitPluginSelector(classified)).toBe(true);
    }
  });

  it('parses owner and repo', () => {
    const classified = classifyPluginSelector('owner/repo.git#v1');
    expect(classified).toMatchObject({ kind: 'github-shorthand', owner: 'owner', repo: 'repo', ref: 'v1' });
  });

  it('never throws on hostile input', () => {
    for (const input of ['\u0000x', 'a'.repeat(5000), '@@@', '///', '#', 'git@', 'https://', 'owner/repo#\u0000']) {
      expect(() => classifyPluginSelector(input)).not.toThrow();
    }
  });

  it('carries a usage exit code of 2', () => {
    const error = new PluginSelectorUsageError('bad;selector');
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('Accepted forms');
    expect(PLUGIN_SELECTOR_USAGE).toContain('git@<host>:<owner>/<repo>');
    expect(PLUGIN_SELECTOR_USAGE).toContain('https://<host>/<owner>/<repo>');
    expect(PLUGIN_SELECTOR_USAGE).toContain('<owner>/<repo>');
  });
});
