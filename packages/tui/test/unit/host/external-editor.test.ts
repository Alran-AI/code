import { describe, expect, it } from 'vitest';
import {
  editTuiDraftInExternalEditor,
  parseTuiExternalEditorCommand,
  resolveTuiExternalEditorCommand,
  type TuiExternalEditorProcessInvocation,
} from '../../../src/host/external-editor.js';

// Regression coverage for Claude Code 2.1.339: "Fixed the external editor not
// opening on macOS and Linux when $EDITOR or $VISUAL contains quotes."
// POSIX shell-word rules: quotes are removable mid-token; a backslash outside
// single quotes escapes the next character literally; inside single quotes a
// backslash is literal.

describe('parseTuiExternalEditorCommand — quoted executables', () => {
  it('strips double quotes around a mid-token executable', () => {
    expect(parseTuiExternalEditorCommand('"code" --wait')).toEqual({
      executable: 'code',
      args: ['--wait'],
    });
  });

  it('strips single quotes around a mid-token executable', () => {
    expect(parseTuiExternalEditorCommand("'code' --wait")).toEqual({
      executable: 'code',
      args: ['--wait'],
    });
  });

  it('keeps spaces inside a quoted executable path', () => {
    expect(parseTuiExternalEditorCommand('"/Applications/My Editor.app/Contents/MacOS/editor" --wait')).toEqual({
      executable: '/Applications/My Editor.app/Contents/MacOS/editor',
      args: ['--wait'],
    });
  });

  it('unwraps a fully-quoted executable with no args', () => {
    // `EDITOR='"/path/with space/editor"'` (shell-exportable quoting) must
    // spawn the bare path, not the inner quotes as literal characters.
    expect(parseTuiExternalEditorCommand(`'"/path/with space/editor"'`)).toEqual({
      executable: '/path/with space/editor',
      args: [],
    });
    // Note: `'code --wait'` as a whole stays one token per POSIX (the space
    // is inside the quotes); only the quote-wrapped *executable* is unwrapped.
  });

  it('concatenates adjacent quoted and unquoted fragments mid-token (POSIX)', () => {
    expect(parseTuiExternalEditorCommand(`co'de' --wait`)).toEqual({
      executable: 'code',
      args: ['--wait'],
    });
    expect(parseTuiExternalEditorCommand(`"co"'de' --wait`)).toEqual({
      executable: 'code',
      args: ['--wait'],
    });
  });

  it('handles mixed quote styles in one command', () => {
    // Inner double quotes are literal inside single quotes per POSIX, but a
    // quote-wrapped executable token is unwrapped one layer (see above).
    expect(parseTuiExternalEditorCommand(`'"/opt/my editor/bin/ed"' -f`)).toEqual({
      executable: '/opt/my editor/bin/ed',
      args: ['-f'],
    });
    expect(parseTuiExternalEditorCommand(`'code' "--wait"`)).toEqual({
      executable: 'code',
      args: ['--wait'],
    });
  });

  it('keeps an empty quoted token as an argument', () => {
    expect(parseTuiExternalEditorCommand(`code '' --wait`)).toEqual({
      executable: 'code',
      args: ['', '--wait'],
    });
  });
});

describe('parseTuiExternalEditorCommand — backslash escapes (POSIX)', () => {
  it('treats a backslash-escaped space outside quotes as a literal space', () => {
    expect(parseTuiExternalEditorCommand('/opt/my\\ editor/bin/ed -f')).toEqual({
      executable: '/opt/my editor/bin/ed',
      args: ['-f'],
    });
  });

  it('escapes the next character literally outside quotes, not only whitespace/quotes', () => {
    // `\/` and `\-` are not in the whitespace/quote/backslash classes: POSIX
    // drops the backslash and keeps the escaped char as-is.
    expect(parseTuiExternalEditorCommand('\\/opt\\/tools\\/editor -f')).toEqual({
      executable: '/opt/tools/editor',
      args: ['-f'],
    });
    expect(parseTuiExternalEditorCommand('/opt/tools/ed\\-itor -f')).toEqual({
      executable: '/opt/tools/ed-itor',
      args: ['-f'],
    });
  });

  it('keeps a backslash before an alphanumeric outside quotes (Windows paths)', () => {
    // Unquoted Windows paths (`C:\Tools\editor.exe`) must not lose their
    // separators; a backslash before a letter/digit stays literal.
    expect(parseTuiExternalEditorCommand('C:\\Tools\\editor.exe')).toEqual({
      executable: 'C:\\Tools\\editor.exe',
      args: [],
    });
  });

  it('escapes a quote character outside quotes instead of opening a quoted region', () => {
    expect(parseTuiExternalEditorCommand(`code\\'s --wait`)).toEqual({
      executable: "code's",
      args: ['--wait'],
    });
  });

  it('keeps a backslash literal inside single quotes', () => {
    // Per POSIX, a backslash inside single quotes is literal — the path
    // `/opt/my\editor/bin/ed` keeps its backslash.
    expect(parseTuiExternalEditorCommand(`'/opt/my\\editor/bin/ed' -f`)).toEqual({
      executable: '/opt/my\\editor/bin/ed',
      args: ['-f'],
    });
  });

  it('removes the backslash before special chars inside double quotes', () => {
    expect(parseTuiExternalEditorCommand('"cost\\$5" --wait')).toEqual({
      executable: 'cost$5',
      args: ['--wait'],
    });
    expect(parseTuiExternalEditorCommand('"a\\`b" --wait')).toEqual({
      executable: 'a`b',
      args: ['--wait'],
    });
  });

  it('keeps a backslash before an ordinary char inside double quotes (POSIX)', () => {
    expect(parseTuiExternalEditorCommand('"/opt/my\\editor/bin/ed" --wait')).toEqual({
      executable: '/opt/my\\editor/bin/ed',
      args: ['--wait'],
    });
  });

  it('keeps a trailing backslash as a literal backslash', () => {
    expect(parseTuiExternalEditorCommand('editor\\')).toEqual({
      executable: 'editor\\',
      args: [],
    });
  });
});

describe('parseTuiExternalEditorCommand — errors and plain commands', () => {
  it('throws on an unmatched double quote', () => {
    expect(() => parseTuiExternalEditorCommand('"code --wait')).toThrow(
      'External editor command has an unmatched quote.',
    );
  });

  it('throws on an unmatched single quote', () => {
    expect(() => parseTuiExternalEditorCommand(`'code --wait`)).toThrow(
      'External editor command has an unmatched quote.',
    );
  });

  it('throws on an empty command', () => {
    expect(() => parseTuiExternalEditorCommand('')).toThrow('External editor command is empty.');
    expect(() => parseTuiExternalEditorCommand('   ')).toThrow(
      'External editor command is empty.',
    );
  });

  it('parses plain unquoted commands unchanged', () => {
    expect(parseTuiExternalEditorCommand('vim')).toEqual({ executable: 'vim', args: [] });
    expect(parseTuiExternalEditorCommand('code --wait')).toEqual({
      executable: 'code',
      args: ['--wait'],
    });
    expect(parseTuiExternalEditorCommand('  nano   -w  ')).toEqual({
      executable: 'nano',
      args: ['-w'],
    });
  });
});

describe('parseTuiExternalEditorCommand — Windows (parse only, no spawn)', () => {
  it('parses a quoted exe path with spaces the same way (shell:true consumer)', () => {
    // On win32 editTuiDraftInExternalEditor spawns with shell:true; the parsed
    // executable must be the unquoted path with spaces intact.
    expect(parseTuiExternalEditorCommand('"C:\\Program Files\\My Editor\\editor.exe" --wait')).toEqual({
      executable: 'C:\\Program Files\\My Editor\\editor.exe',
      args: ['--wait'],
    });
  });
});

describe('resolveTuiExternalEditorCommand', () => {
  it('returns an unset/empty/unconfigured command unchanged (no fallback off win32)', () => {
    expect(resolveTuiExternalEditorCommand({ env: {}, platform: 'linux' })).toBeUndefined();
    expect(resolveTuiExternalEditorCommand({ env: { EDITOR: '  ' }, platform: 'linux' })).toBeUndefined();
  });

  it('keeps the notepad fallback on win32', () => {
    expect(resolveTuiExternalEditorCommand({ env: {}, platform: 'win32' })).toBe('notepad');
  });

  it('prefers VISUAL over EDITOR and trims surrounding whitespace', () => {
    expect(
      resolveTuiExternalEditorCommand({
        env: { EDITOR: 'vim', VISUAL: '  "code" --wait  ' },
        platform: 'linux',
      }),
    ).toBe('"code" --wait');
  });
});

describe('editTuiDraftInExternalEditor — invocation wiring', () => {
  it('passes the unquoted executable and args to the process runner (POSIX, shell:false)', async () => {
    const invocations: TuiExternalEditorProcessInvocation[] = [];
    const runProcess = async (invocation: TuiExternalEditorProcessInvocation) => {
      invocations.push(invocation);
      return { exitCode: 0, signal: null };
    };
    await editTuiDraftInExternalEditor({
      command: '"/Applications/My Editor.app/Contents/MacOS/editor" --wait',
      draft: 'hello',
      cwd: '/tmp',
      platform: 'darwin',
      runProcess,
    });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.executable).toBe('/Applications/My Editor.app/Contents/MacOS/editor');
    expect(invocations[0]?.args.slice(0, 1)).toEqual(['--wait']);
    expect(invocations[0]?.shell).toBe(false);
  });

  it('uses shell:true on win32 with the unquoted exe path', async () => {
    const invocations: TuiExternalEditorProcessInvocation[] = [];
    const runProcess = async (invocation: TuiExternalEditorProcessInvocation) => {
      invocations.push(invocation);
      return { exitCode: 0, signal: null };
    };
    await editTuiDraftInExternalEditor({
      command: '"C:\\Program Files\\My Editor\\editor.exe" --wait',
      draft: 'hello',
      cwd: '/tmp',
      platform: 'win32',
      runProcess,
    });
    expect(invocations[0]?.executable).toBe('C:\\Program Files\\My Editor\\editor.exe');
    expect(invocations[0]?.shell).toBe(true);
  });

  it('surfaces a spawn ENOENT from the default runner instead of swallowing it', async () => {
    await expect(
      editTuiDraftInExternalEditor({
        command: '"/definitely/missing/alran-editor-xyz" --wait',
        draft: 'hello',
        cwd: '/tmp',
        platform: 'linux',
      }),
    ).rejects.toThrowError(/ENOENT/);
  });
});
