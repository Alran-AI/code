import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  collectTildePathOptionValue,
  expandTildeFlagValue,
  expandTildeOptionValue,
  expandTildePath,
  stripMatchingQuotes,
} from '../../../src/cli/path-flags.js';
import { createTuiProgram } from '../../../src/cli/program.js';

const HOME = '/fake/home/user';

describe('expandTildePath', () => {
  it.each([
    ['~', HOME],
    ['~/settings.json', join(HOME, 'settings.json')],
    ['~/a/b/c.log', join(HOME, 'a/b/c.log')],
    ['~\\win\\file.txt', join(HOME, 'win\\file.txt')],
    // Only a bare ~ expands; ~user is left alone.
    ['~root/x', '~root/x'],
    ['~root', '~root'],
    // ~ not at the start is not a home reference.
    ['a/~/b', 'a/~/b'],
    ['x~', 'x~'],
    ['~~/x', '~~/x'],
    ['relative/path', 'relative/path'],
    ['./~/x', './~/x'],
    ['/absolute/~/x', '/absolute/~/x'],
    ['', ''],
    [' ', ' '],
  ])('expands %j to %j', (value, expected) => {
    expect(expandTildePath(value, HOME)).toBe(expected);
  });

  it('returns non-string values untouched', () => {
    expect(expandTildePath(undefined as unknown as string, HOME)).toBeUndefined();
    expect(expandTildePath(null as unknown as string, HOME)).toBeNull();
  });

  it('defaults to the OS home directory', () => {
    expect(expandTildePath('~')).toBe(expandTildePath('~', expandTildePath('~')));
    expect(expandTildePath('~').length).toBeGreaterThan(1);
  });
});

describe('stripMatchingQuotes', () => {
  it.each([
    ['"~/a b/x"', '~/a b/x'],
    ["'~/a b/x'", '~/a b/x'],
    ['"plain"', 'plain'],
    ["'a'", 'a'],
    ['""', ''],
    ["''", ''],
    // Mismatched or partial quotes are preserved.
    ['"open', '"open'],
    ["close'", "close'"],
    ['"mixed\'', '"mixed\''],
    ['noquotes', 'noquotes'],
    ['"', '"'],
    ["'", "'"],
    ['', ''],
  ])('strips %j to %j', (value, expected) => {
    expect(stripMatchingQuotes(value)).toBe(expected);
  });
});

describe('expandTildeOptionValue', () => {
  it.each([
    ['~/settings.json', join(HOME, 'settings.json')],
    ['"~/a b/x.json"', join(HOME, 'a b/x.json')],
    ["'~/a b/x.json'", join(HOME, 'a b/x.json')],
    ['"plain/path"', 'plain/path'],
    ['~/x', join(HOME, 'x')],
    ['~/', HOME],
  ])('expands %j to %j', (value, expected) => {
    expect(expandTildeOptionValue(value, HOME)).toBe(expected);
  });
});

describe('expandTildeFlagValue', () => {
  it.each([
    // The `--flag=value` form a shell never expands.
    ['--settings=~/settings.json', `--settings=${join(HOME, 'settings.json')}`],
    ['--debug-file=~/debug.log', `--debug-file=${join(HOME, 'debug.log')}`],
    ['--config="~/a b/cfg.json"', `--config=${join(HOME, 'a b/cfg.json')}`],
    ["--file='~/x y.png'", `--file=${join(HOME, 'x y.png')}`],
    // Non-tilde values and no-`=` forms pass through (after quote stripping).
    ['--config=/etc/alran.json', '--config=/etc/alran.json'],
    ['--config=relative.json', '--config=relative.json'],
    ['--config=~root/x.json', '--config=~root/x.json'],
    ['--config=', '--config='],
    ['~/bare.json', join(HOME, 'bare.json')],
    // Only the first `=` separates the flag; trailing content is preserved.
    ['--config=~/a=b.json', `--config=${join(HOME, 'a=b.json')}`],
  ])('expands %j to %j', (raw, expected) => {
    expect(expandTildeFlagValue(raw, HOME)).toBe(expected);
  });
});

describe('collectTildePathOptionValue', () => {
  it('expands and accumulates repeatable values', () => {
    expect(collectTildePathOptionValue('~/a.json', [], HOME)).toEqual([
      join(HOME, 'a.json'),
    ]);
    expect(
      collectTildePathOptionValue('~/b.json', [join(HOME, 'a.json')], HOME),
    ).toEqual([join(HOME, 'a.json'), join(HOME, 'b.json')]);
  });
});

describe('program path-flag wiring', () => {
  const originalHome = process.env.HOME;

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  function program() {
    process.env.HOME = HOME;
    const runExec = vi.fn(async () => undefined);
    const command = createTuiProgram({
      version: 'test',
      launchTui: vi.fn(async () => undefined),
      runExec,
      runLogin: vi.fn(async () => undefined),
      runLogout: vi.fn(async () => undefined),
      runUpdate: vi.fn(async () => undefined),
    })
      .exitOverride()
      .configureOutput({ writeErr: () => undefined });
    return { command, runExec };
  }

  it('expands ~/ in --config=, --cwd, --file, --diagnostics-dir and --output-last-message', async () => {
    const { command, runExec } = program();
    await command.parseAsync(
      [
        'exec',
        '--config=~/cfg/runtime.json',
        '--cwd=~/work/dir',
        '--file=~/shots/a b.png',
        '--diagnostics-dir=~/diag',
        '--output-last-message=~/out/last.md',
        'hello',
      ],
      { from: 'user' },
    );
    expect(runExec).toHaveBeenCalledOnce();
    const options = runExec.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(options.config).toBe(join(HOME, 'cfg/runtime.json'));
    expect(options.cwd).toBe(join(HOME, 'work/dir'));
    expect(options.file).toEqual([join(HOME, 'shots/a b.png')]);
    expect(options.diagnosticsDir).toBe(join(HOME, 'diag'));
    expect(options.outputLastMessage).toBe(join(HOME, 'out/last.md'));
  });

  it('expands ~/ in --system-prompt-file=', async () => {
    const { command, runExec } = program();
    await command.parseAsync(['exec', '--system-prompt-file=~/prompts/id.md', 'hello'], {
      from: 'user',
    });
    const options = runExec.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(options.systemPromptFile).toBe(join(HOME, 'prompts/id.md'));
  });

  it('does not expand non-path flags (--model, --session, --link-name)', async () => {
    const { command, runExec } = program();
    await command.parseAsync(
      ['exec', '--model=~/not-a-path', '--session=~/also-not', '--link-name=~', 'hello'],
      { from: 'user' },
    );
    const options = runExec.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(options.model).toBe('~/not-a-path');
    expect(options.session).toBe('~/also-not');
    expect(options.linkName).toBe('~');
  });

  it('expands the init directory argument', async () => {
    const launchTui = vi.fn(async () => undefined);
    process.env.HOME = HOME;
    const command = createTuiProgram({
      version: 'test',
      launchTui,
      runExec: vi.fn(async () => undefined),
      runLogin: vi.fn(async () => undefined),
      runLogout: vi.fn(async () => undefined),
      runUpdate: vi.fn(async () => undefined),
    })
      .exitOverride()
      .configureOutput({ writeErr: () => undefined });
    await command.parseAsync(['init', '~/projects/demo'], { from: 'user' });
    expect(launchTui).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceDir: join(HOME, 'projects/demo') }),
    );
  });
});
