import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CommandSpec } from '../../src/engine/index.js';
import { Integrator, pause, processAlive, Processes, readTail, Worktrees } from '../../src/node/index.js';
import { git, repository, tempDir } from './helpers.js';

const env = { PATH: process.env.PATH };
const sh = (name: string, script: string, more: Partial<CommandSpec> = {}): CommandSpec => ({
  name,
  argv: ['/bin/sh', '-c', script],
  env,
  timeoutMs: 20_000,
  ...more,
});

function setup(files?: Record<string, string>) {
  const project = repository(files);
  const processes = new Processes(path.join(tempDir(), 'effects'));
  const trees = new Worktrees({ repository: project, root: path.join(tempDir(), 'ws'), processes });
  return { project, processes, trees, integrator: new Integrator(project) };
}

describe('processes', () => {
  it('returns exit code, output and input, with awkward arguments intact', async () => {
    const processes = new Processes(tempDir());
    const result = await processes.start({
      name: 'a b/c',
      argv: ['/bin/sh', '-c', 'cat; printf "%s" "$1"; echo oops >&2; exit 3', 'x', `it's "$HOME" \n*`],
      env,
      stdin: 'from stdin|',
      timeoutMs: 5_000,
      cwd: tempDir(),
    });
    expect(result).toMatchObject({ code: 3, timedOut: false, cancelled: false });
    expect(readTail(result.stdoutPath)).toBe(`from stdin|it's "$HOME" \n*`);
    expect(readTail(result.stderrPath)).toBe('oops\n');
  });

  it('kills the whole group on timeout, on cancel, and after the end', async () => {
    const processes = new Processes(tempDir());
    const cwd = tempDir();
    const pidIn = (name: string): number => Number(readFileSync(path.join(cwd, name), 'utf8'));
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 400);
    const [late, cancelled, left] = await Promise.all([
      processes.start({ ...sh('late', 'sleep 60 & echo $! > late; wait', { timeoutMs: 300 }), cwd }),
      processes.start({ ...sh('cancel', 'sleep 60 & echo $! > cancel; wait', { signal: abort.signal }), cwd }),
      processes.start({ ...sh('left', 'sleep 60 & echo $! > left'), cwd }),
    ]);
    expect(late).toMatchObject({ code: null, timedOut: true });
    expect(cancelled).toMatchObject({ code: null, cancelled: true });
    expect(left.code).toBe(0);
    await pause(200);
    for (const name of ['late', 'cancel', 'left']) expect(processAlive(pidIn(name)), name).toBe(false);
  });

  it('finds a running, a finished and a vanished command again', async () => {
    const dir = tempDir();
    const cwd = tempDir();
    const running = sh('running', 'sleep 0.6; echo done');
    void new Processes(dir).start({ ...running, cwd });
    await pause(150);
    const later = new Processes(dir);
    const result = await later.reattach(running);
    expect(result?.code).toBe(0);
    expect(readTail(result!.stdoutPath)).toBe('done\n');
    expect((await later.reattach(running))?.code).toBe(0);
    expect(await later.reattach(sh('never', ''))).toBeUndefined();
    // As after a reboot: a pid, no process, no exit code.
    rmSync(path.join(dir, 'running', 'exit'));
    expect(await later.reattach(running)).toBeUndefined();
  });

  it('reports every command that ran, even many at once and one that was killed', async () => {
    const processes = new Processes(tempDir());
    const cwd = tempDir();
    const names = Array.from({ length: 40 }, (_, index) => `n${String(index)}`);
    const results = await Promise.all(names.map((name) => processes.start({ ...sh(name, 'exit 5'), cwd })));
    expect(results.map((result) => result.code)).toEqual(names.map(() => 5));
    const killed = await processes.start({ ...sh('killed', 'kill -9 $PPID; sleep 60'), cwd });
    expect(killed).toMatchObject({ code: null, timedOut: false, cancelled: false });
  });

  it('leaves a stranger alone that got the pid of a finished command', async () => {
    const dir = tempDir();
    const stranger = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    const processes = new Processes(dir);
    await processes.start({ ...sh('old', 'true'), cwd: tempDir() });
    writeFileSync(path.join(dir, 'old', 'pid'), String(stranger.pid));
    expect((await processes.reattach(sh('old', 'true')))?.code).toBe(0);
    await pause(50);
    expect(stranger.signalCode).toBeNull();
    stranger.kill();
  });

  it('says so when a command does not exist', async () => {
    const processes = new Processes(tempDir());
    const result = await processes.start({
      name: 'x', argv: ['no-such-program'], env, timeoutMs: 5_000, cwd: tempDir(),
    });
    expect(result.code).toBe(127);
    await expect(
      processes.start({ name: 'y', argv: ['true'], env, timeoutMs: 5_000, cwd: '/no/such/dir' }),
    ).rejects.toThrow('cannot start');
  });
});

describe('worktrees', () => {
  it('snapshots new, changed, deleted and renamed files, without ignored ones', async () => {
    const { project, trees } = setup({ 'a.txt': 'a\n', 'old.txt': 'same\n', gone: 'x', '.gitignore': 'dist\n' });
    const workspace = await trees.create({ id: 'one', ref: 'HEAD' });
    await trees.run(
      workspace,
      sh('edit', 'echo b > a.txt; mv old.txt new.txt; rm gone; mkdir dist sub; echo x > dist/x; echo n > "sub/ü n.txt"'),
    );
    const { commit, files } = await trees.snapshot(workspace, 'work');
    expect([...files].sort()).toEqual(['a.txt', 'gone', 'new.txt', 'old.txt', 'sub/ü n.txt']);
    expect(git(project, 'show', `${commit}:a.txt`)).toBe('b');
    expect(git(project, 'rev-parse', `${commit}^`)).toBe(workspace.base);
  });

  it('leaves the checkout, the branches and the index of the user alone', async () => {
    const { project, trees } = setup();
    writeFileSync(path.join(project, 'README.md'), 'work in progress\n');
    writeFileSync(path.join(project, 'untracked'), 'mine\n');
    const before = [git(project, 'status', '--porcelain'), git(project, 'for-each-ref')];
    const workspace = await trees.create({ id: 'one', ref: 'HEAD' });
    await trees.run(workspace, sh('edit', 'echo changed > README.md; git add -A; git commit -qm mine || true'));
    await trees.snapshot(workspace, 'work');
    await trees.destroy('one');
    expect([git(project, 'status', '--porcelain'), git(project, 'for-each-ref')]).toEqual(before);
    expect(git(project, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(existsSync(workspace.dir)).toBe(false);
  });

  it('snapshots against the base even when the worker committed', async () => {
    const { trees } = setup();
    const workspace = await trees.create({ id: 'one', ref: 'HEAD' });
    const commit = 'git -c user.name=w -c user.email=w@w.invalid commit -qm sneaky';
    await trees.run(workspace, sh('edit', `echo hidden > hidden.txt; git add -A; ${commit}`));
    expect((await trees.snapshot(workspace, 'work')).files).toEqual(['hidden.txt']);
    expect((await trees.open('one'))?.base).toBe(workspace.base);
  });

  it('does not run programs that a worker planted', async () => {
    const { trees } = setup();
    const workspace = await trees.create({ id: 'one', ref: 'HEAD' });
    const proof = path.join(tempDir(), 'pwned');
    // A replaced .git with a config that makes git start a program.
    const evil = path.join(tempDir(), 'evil');
    git(tempDir(), 'init', '--quiet', evil);
    git(evil, 'config', 'core.fsmonitor', `touch ${proof}; false`);
    git(evil, 'config', 'filter.x.clean', `touch ${proof}`);
    writeFileSync(path.join(workspace.dir, '.gitattributes'), '* filter=x\n');
    writeFileSync(path.join(workspace.dir, '.git'), `gitdir: ${evil}/.git\n`);
    writeFileSync(path.join(workspace.dir, 'new.txt'), 'x\n');
    const { files } = await trees.snapshot(workspace, 'work');
    expect(files).toContain('new.txt');
    expect(existsSync(proof)).toBe(false);
  });

  it('refuses a repository inside the workspace instead of losing its files', async () => {
    const { trees } = setup({ 'src/a': 'a\n', '.gitignore': 'vendor\n' });
    const workspace = await trees.create({ id: 'one', ref: 'HEAD' });
    const nest = (dir: string) => git(workspace.dir, 'init', '--quiet', path.join(workspace.dir, dir));
    nest('vendor/ignored');
    expect((await trees.snapshot(workspace, 'work')).files).toEqual([]);
    nest('empty');
    writeFileSync(path.join(workspace.dir, 'empty', 'x'), 'x');
    await expect(trees.snapshot(workspace, 'work')).rejects.toThrow('another git repository: empty/');
    git(path.join(workspace.dir, 'empty'), 'add', '.');
    git(path.join(workspace.dir, 'empty'), 'commit', '--quiet', '-m', 'x');
    await expect(trees.snapshot(workspace, 'work')).rejects.toThrow('another git repository: empty/');
    rmSync(path.join(workspace.dir, 'empty'), { recursive: true });
    // Around files that are already tracked, git sees through it.
    nest('src');
    writeFileSync(path.join(workspace.dir, 'src', 'b'), 'b');
    git(path.join(workspace.dir, 'src'), 'add', '.');
    git(path.join(workspace.dir, 'src'), 'commit', '--quiet', '-m', 'x');
    expect((await trees.snapshot(workspace, 'work')).files).toEqual(['src/b']);
  });

  it('forks the content of now and replaces a workspace with the same id', async () => {
    const { trees } = setup();
    const one = await trees.create({ id: 'one', ref: 'HEAD' });
    writeFileSync(path.join(one.dir, 'x'), '1');
    const two = await trees.fork(one, 'two');
    writeFileSync(path.join(one.dir, 'x'), '2');
    expect(readFileSync(path.join(two.dir, 'x'), 'utf8')).toBe('1');
    const again = await trees.create({ id: 'one', ref: 'HEAD' });
    expect(existsSync(path.join(again.dir, 'x'))).toBe(false);
    await expect(trees.create({ id: 'z', ref: 'nope' })).rejects.toThrow('does not exist');
  });

  it('creates many at once', async () => {
    const { trees } = setup();
    const all = await Promise.all(
      Array.from({ length: 6 }, (_, index) => trees.create({ id: `w${String(index)}`, ref: 'HEAD' })),
    );
    for (const { dir } of all) expect(existsSync(path.join(dir, 'README.md'))).toBe(true);
  });
});

describe('the integrator', () => {
  const REF = 'refs/alran-ultra/r/integration';

  async function leaf(trees: Worktrees, id: string, file: string, content: string): Promise<string> {
    const workspace = await trees.create({ id, ref: 'HEAD' });
    mkdirSync(path.dirname(path.join(workspace.dir, file)), { recursive: true });
    writeFileSync(path.join(workspace.dir, file), content);
    return (await trees.snapshot(workspace, id)).commit;
  }

  it('merges, reports conflicts with their files, and never touches the checkout', async () => {
    const { project, trees, integrator } = setup({ shared: '1\n2\n3\n' });
    await integrator.ensureRef(REF, git(project, 'rev-parse', 'HEAD'));
    const a = await leaf(trees, 'a', 'shared', 'A\n2\n3\n');
    const b = await leaf(trees, 'b', 'shared', 'B\n2\n3\n');
    const c = await leaf(trees, 'c', 'dir/new', 'c\n');
    const merge = (commit: string, key: string) => integrator.merge({ ref: REF, commit, key, message: key });
    expect(await merge(a, 'merge:a')).toMatchObject({ status: 'merged', files: ['shared'] });
    const head = await integrator.resolve(REF);
    expect(await merge(b, 'merge:b')).toMatchObject({ status: 'conflict', files: ['shared'] });
    expect(await integrator.resolve(REF)).toBe(head);
    expect(await merge(c, 'merge:c')).toMatchObject({ status: 'merged', files: ['dir/new'] });
    expect(git(project, 'show', `${REF}:shared`)).toBe('A\n2\n3');
    expect(git(project, 'status', '--porcelain')).toBe('');
  });

  it('finds its own merge again and does not merge twice', async () => {
    const { project, trees, integrator } = setup();
    await integrator.ensureRef(REF, git(project, 'rev-parse', 'HEAD'));
    const input = { ref: REF, commit: await leaf(trees, 'a', 'a', 'a'), key: 'merge:a', message: 'a' };
    const first = await integrator.merge(input);
    expect(await integrator.find(REF, 'merge:a')).toEqual(first);
    expect(await integrator.find(REF, 'merge')).toBeUndefined();
    expect(await integrator.merge(input)).toEqual(first);
    expect(await integrator.merge({ ...input, key: 'other' })).toMatchObject({ status: 'unchanged' });
  });

  it('loses nothing when merges race, and moves a ref only from the expected place', async () => {
    const { project, trees, integrator } = setup();
    const start = git(project, 'rev-parse', 'HEAD');
    await integrator.ensureRef(REF, start);
    const names = ['a', 'b', 'c', 'd'];
    const commits = await Promise.all(names.map((name) => leaf(trees, name, name, name)));
    await Promise.all(
      commits.map((commit, index) =>
        integrator.merge({ ref: REF, commit, key: `m:${names[index]!}`, message: 'm' }),
      ),
    );
    const files = git(project, 'ls-tree', '--name-only', REF).split('\n');
    expect(files).toEqual(['README.md', ...names]);
    expect(await integrator.moveRef(REF, start, commits[0]!)).toBe(false);
    expect(await integrator.ensureRef(REF, start)).not.toBe(start);
  });
});
