import { watch } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSkillRegistry, type SkillRegistryWatcher } from '../src/registry.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/**
 * Mirror of the probe in skill-directory-symlinks.test.ts: an exhausted
 * inotify watch budget would make the live-reload assertions fail for an
 * environment reason, not a code reason.
 */
const canWatchFiles = (() => {
  try {
    watch(tmpdir(), { persistent: false }).close();
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return !(code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE');
  }
})();

async function makeFixtureDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeSkill(
  dir: string,
  name: string,
  body = 'Initial instructions',
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  await writeFile(
    file,
    `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n\n${body}\n`,
    'utf8',
  );
  return file;
}

function skillNames(registry: Awaited<ReturnType<typeof createSkillRegistry>>): string[] {
  return registry.getAvailableSkills().map((skill) => skill.name);
}

async function waitForSkillContent(
  registry: Awaited<ReturnType<typeof createSkillRegistry>>,
  name: string,
  body: string,
  timeout = 6000,
): Promise<void> {
  await vi.waitFor(
    () => {
      const skill = registry.getAvailableSkills().find((candidate) => candidate.name === name);
      expect(skill?.content).toContain(body);
    },
    { timeout, interval: 100 },
  );
}

describe('skills located under a .git directory', () => {
  it('loads a skill at <root>/.git/skills/demo/SKILL.md', async () => {
    const root = await makeFixtureDir('skill-git-root-');
    const demoDir = path.join(root, '.git', 'skills', 'demo');
    const file = await writeSkill(demoDir, 'demo');
    await writeSkill(path.join(root, 'normal'), 'normal');

    const registry = await createSkillRegistry([
      { id: 'test', kind: 'workspace', rootPath: root },
    ]);

    expect(skillNames(registry).sort()).toEqual(['demo', 'normal']);
    const demo = registry
      .getAvailableSkills()
      .find((candidate) => candidate.name === 'demo');
    expect(demo?.locationUri).toContain(path.join('.git', 'skills', 'demo', 'SKILL.md'));
    expect(registry.readByLocationUri(demo!.locationUri)).toContain('Initial instructions');
    expect(demo?.locationUri).toContain(path.dirname(file));
  });

  it('does not scan arbitrary .git internals as skills', async () => {
    const root = await makeFixtureDir('skill-git-internals-');
    await writeSkill(path.join(root, '.git', 'hooks', 'demo'), 'hooks-skill');
    await writeSkill(path.join(root, '.git', 'objects', 'demo'), 'objects-skill');
    // A skill dir directly under .git is not part of the documented
    // <root>/.git/skills layout and stays undiscovered.
    await writeSkill(path.join(root, '.git', 'demo'), 'direct-skill');
    await writeSkill(path.join(root, '.git', 'skills', 'demo'), 'demo');

    const registry = await createSkillRegistry([
      { id: 'test', kind: 'workspace', rootPath: root },
    ]);

    expect(skillNames(registry)).toEqual(['demo']);
  });

  it('stops descending past the .git/skills container depth', async () => {
    const root = await makeFixtureDir('skill-git-depth-');
    // .git/skills is the container; a category level below it is still a
    // container for per-skill directories.
    await writeSkill(path.join(root, '.git', 'skills', 'category', 'demo'), 'demo');
    // Beyond that, directories are skill leaves: a SKILL.md nested inside a
    // skill directory must not register a second skill.
    await writeSkill(
      path.join(root, '.git', 'skills', 'category', 'demo', 'nested'),
      'nested',
    );

    const registry = await createSkillRegistry([
      { id: 'test', kind: 'workspace', rootPath: root },
    ]);

    expect(skillNames(registry)).toEqual(['demo']);
  });

  it('refresh() reloads an edited skill under .git', async () => {
    const root = await makeFixtureDir('skill-git-refresh-');
    const file = await writeSkill(path.join(root, '.git', 'skills', 'demo'), 'demo');

    const registry = await createSkillRegistry([
      { id: 'test', kind: 'workspace', rootPath: root },
    ]);
    const demo = registry
      .getAvailableSkills()
      .find((candidate) => candidate.name === 'demo');
    expect(demo?.content).toContain('Initial instructions');

    await writeFile(
      file,
      '---\nname: demo\ndescription: demo skill\n---\n# demo\n\nUpdated instructions\n',
      'utf8',
    );
    await registry.refresh();
    expect(
      registry.getAvailableSkills().find((candidate) => candidate.name === 'demo')?.content,
    ).toContain('Updated instructions');
  });

  it('still loads a normal first-level skill unchanged', async () => {
    const root = await makeFixtureDir('skill-normal-');
    await writeSkill(path.join(root, 'plain'), 'plain');

    const registry = await createSkillRegistry([
      { id: 'test', kind: 'workspace', rootPath: root },
    ]);

    expect(skillNames(registry)).toEqual(['plain']);
  });

  it('does not descend into node_modules', async () => {
    const root = await makeFixtureDir('skill-node-modules-');
    await writeSkill(path.join(root, 'node_modules', 'demo'), 'dep-skill');
    await writeSkill(path.join(root, '.git', 'skills', 'node_modules', 'demo'), 'dep-skill');
    await writeSkill(path.join(root, '.git', 'skills', 'demo'), 'demo');

    const registry = await createSkillRegistry([
      { id: 'test', kind: 'workspace', rootPath: root },
    ]);

    expect(skillNames(registry)).toEqual(['demo']);
  });

  it.skipIf(!canWatchFiles)(
    'watcher reloads edits to a skill under .git without a manual refresh',
    async () => {
      const root = await makeFixtureDir('skill-git-watch-');
      await writeSkill(path.join(root, '.git', 'skills', 'demo'), 'demo');

      const registry = await createSkillRegistry([
        { id: 'test', kind: 'workspace', rootPath: root },
      ]);
      expect(skillNames(registry)).toEqual(['demo']);

      const onChange = vi.fn();
      const watcher: SkillRegistryWatcher = registry.watch({ onChange });
      cleanups.push(() => watcher.close());

      // Observe a real watcher event before the one-shot edit below, so the
      // assertions prove the .git subtree is armed rather than racy.
      await vi.waitFor(
        async () => {
          if (onChange.mock.calls.length === 0) {
            await writeFile(path.join(root, '.git', 'skills', '.watch-ready'), String(Date.now()));
          }
          expect(onChange).toHaveBeenCalled();
        },
        { timeout: 6000, interval: 250 },
      );
      onChange.mockClear();

      await writeSkill(path.join(root, '.git', 'skills', 'demo'), 'demo', 'Updated instructions');
      await waitForSkillContent(registry, 'demo', 'Updated instructions');
      expect(onChange).toHaveBeenCalled();
    },
    15000,
  );

  it.skipIf(!canWatchFiles)(
    'watcher discovers a skill created under .git/skills after watch starts',
    async () => {
      const root = await makeFixtureDir('skill-git-watch-create-');
      await mkdir(path.join(root, '.git', 'skills'), { recursive: true });

      const registry = await createSkillRegistry([
        { id: 'test', kind: 'workspace', rootPath: root },
      ]);
      expect(registry.getAvailableSkills()).toEqual([]);

      const onChange = vi.fn();
      const watcher: SkillRegistryWatcher = registry.watch({ onChange });
      cleanups.push(() => watcher.close());

      await vi.waitFor(
        async () => {
          if (onChange.mock.calls.length === 0) {
            await writeFile(path.join(root, '.git', 'skills', '.watch-ready'), String(Date.now()));
          }
          expect(onChange).toHaveBeenCalled();
        },
        { timeout: 6000, interval: 250 },
      );
      onChange.mockClear();

      await writeSkill(path.join(root, '.git', 'skills', 'demo'), 'demo');
      await waitForSkillContent(registry, 'demo', 'Initial instructions');
      expect(onChange).toHaveBeenCalled();
    },
    15000,
  );
});
