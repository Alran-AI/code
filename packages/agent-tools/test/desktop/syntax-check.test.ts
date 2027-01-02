import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalEditTool, LocalReadTool, LocalWriteTool } from '../../src/desktop/local-pi-tools.js';
import { describeBrokenSyntax } from '../../src/desktop/syntax-check.js';

const check = (shownPath: string, before: string | undefined, after: string, broken = new Set<string>()) =>
  describeBrokenSyntax({ path: `/p/${shownPath}`, shownPath, before, after, broken });
const installed = (command: string, ...args: string[]) => spawnSync(command, args).error === undefined;

describe('broken syntax', () => {
  it.each([
    ['a.js', 'f({\n  a: 1,\n});\n', 'f({\n  a: 1,\n);\n', /does not parse any more \(checked with Node\.js\)\. Line 3: /u],
    ['a.ts', 'const a: number = 1;\n', 'const a: number = ;\n', /Line 1: Expression expected\n> const a: number = ;/u],
    ['a.json', '{"a": 1}', '{"a": 1,}', /checked with JSON\.parse/u],
  ])('is reported with its line: %s', async (name, before, after, expected) => {
    expect(await check(name, before, after)).toMatch(expected);
  });

  it.each([
    ['python3', ['--version'], 'a.py', 'def f():\n  return 1\n', 'def f(:\n  return 1\n', /Line 1: invalid syntax\n> def f\(:/u],
    ['bash', ['--version'], 'a.sh', 'if true; then echo; fi\n', 'if true; then echo\n', /Line \d: syntax error/u],
    ['php', ['-v'], 'a.php', '<?php\necho 1;\n', '<?php\nfunction f( {\n', /Line 2: syntax error/u],
    ['gofmt', ['-h'], 'a.go', 'package a\n', 'package a\nfunc f( {\n', /Line 2: expected/u],
  ])('is found by %s, when it is there', async (command, probe, name, before, after, expected) => {
    const said = await check(name, before, after);
    if (installed(command, ...probe)) expect(said).toMatch(expected);
    else expect(said).toBeUndefined();
  });

  it('is not claimed for what this check cannot read', async () => {
    // JSX, a CommonJS module that returns early, TypeScript that Node.js does not run, comments.
    expect(await check('a.js', undefined, 'export const a = () => <b>{x}</b>;\n')).toBeUndefined();
    expect(await check('a.js', undefined, 'if (done) return;\nrun();\n')).toBeUndefined();
    expect(await check('a.ts', undefined, 'enum A { B }\nnamespace C { export const d = 1; }\n')).toBeUndefined();
    expect(await check('tsconfig.json', undefined, '{ // strict\n "a": 1 }')).toBeUndefined();
    expect(await check('a.rs', undefined, 'fn (')).toBeUndefined();
    expect(await check('a.js', 'was broken (', 'is broken ((')).toBeUndefined();
  });

  it('is reported until it is mended', async () => {
    const broken = new Set<string>();
    expect(await check('a.js', undefined, 'f(', broken)).toContain('a.js does not parse (');
    expect(await check('a.js', 'f(', 'f((', broken)).toContain('a.js still does not parse');
    expect(await check('a.js', 'f((', 'f();', broken)).toBeUndefined();
    expect(await check('a.js', 'f();', 'f(;', broken)).toContain('does not parse any more');
  });

  it('writes nothing to the terminal', async () => {
    const warn = vi.spyOn(process, 'emitWarning');
    await check('a.ts', undefined, 'const a: number = 1;');
    expect(warn).not.toHaveBeenCalled();
    expect(process.emitWarning).toBe(warn);
  });
});

describe('edit and write', () => {
  let root: string;
  let file: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'syntax-check-'));
    file = join(root, 'a.js');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const context = () => ({ sessionId: root, turnId: 't' }) as never;

  it('keep the change and say what broke', async () => {
    await writeFile(file, 'f({\n  a: 1,\n});\n');
    await new LocalReadTool(root).execute(context(), { path: file });
    const edit = (old_string: string, new_string: string) =>
      new LocalEditTool(root).execute(context(), { file_path: file, old_string, new_string });
    const broke = await edit('});', ');');
    expect(broke.isError).not.toBe(true);
    expect(broke.text).toMatch(/does not parse any more/u);
    expect(broke.content.at(-1)).toMatchObject({ type: 'text', text: expect.stringMatching(/Correct this first\.$/u) });
    expect(await readFile(file, 'utf8')).toBe('f({\n  a: 1,\n);\n');
    const mended = await edit(');', '});');
    expect(mended.text).not.toContain('parse');
    const wrote = await new LocalWriteTool(root).execute(context(), { path: file, content: 'f(\n' });
    expect(wrote.text).toMatch(/does not parse any more/u);
  });
});
