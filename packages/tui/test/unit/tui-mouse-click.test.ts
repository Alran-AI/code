import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { Editor } from '../../src/tui/engine/public.js';
import { TuiPermissionPicker } from '../../src/tui/features/interaction/permission-picker.js';
import { guardTypeahead } from '../../src/tui/features/interaction/typeahead-guard.js';
import { TuiSessionManager } from '../../src/tui/features/session/manager.js';
import { createTranscriptCell } from '../../src/tui/transcript/model.js';
import { TranscriptView } from '../../src/tui/transcript/view.js';
import { TuiInlinePanelHost } from '../../src/tui/shell/inline-panel.js';

const CLICK = { action: 'press', button: 'primary' } as const;

function editorWith(text: string, width = 40) {
  const tui = { terminal: { rows: 30, columns: width }, requestRender: vi.fn() };
  const plain = (value: string) => value;
  const editor = new Editor(tui as never, { borderColor: plain, selectList: {} as never });
  editor.setText(text);
  editor.render(width);
  return editor;
}

describe('click into the prompt', () => {
  it('puts the cursor where the click landed', () => {
    const editor = editorWith('hello wide world');
    // Row 0 is the top border.
    editor.handleMouse({ ...CLICK, x: 6, y: 1 });
    expect(editor.getCursor()).toEqual({ line: 0, col: 6 });
  });

  it('counts wide characters as two columns', () => {
    const editor = editorWith('設定ファイル');
    editor.handleMouse({ ...CLICK, x: 4, y: 1 });
    expect(editor.getCursor()).toEqual({ line: 0, col: 2 });
  });

  it('reaches a later line and stops at its end', () => {
    const editor = editorWith('one\ntwo');
    editor.handleMouse({ ...CLICK, x: 20, y: 2 });
    expect(editor.getCursor()).toEqual({ line: 1, col: 3 });
  });

  it('leaves a text click to the selection', () => {
    expect(editorWith('hello').handleMouse({ ...CLICK, x: 1, y: 1 })).toBe(false);
  });
});

function shownPrompt() {
  const decide = vi.fn();
  const picker = new TuiPermissionPicker(
    { requestId: 'r1', toolName: 'bash', toolInput: '{"command":"echo 1 Allow"}' },
    decide,
    vi.fn(),
  );
  let clock = 1_000;
  guardTypeahead(picker, { quietMs: 600, keepText: () => {}, now: () => clock });
  const host = new TuiInlinePanelHost();
  host.show(picker);
  const lines = host.render(80);
  return {
    decide,
    lines,
    wait: (ms: number) => {
      clock += ms;
    },
    click: (label: string) => {
      const row = lines.findLastIndex((line) => line.includes(label));
      return host.handleMouse({ ...CLICK, x: 6, y: row });
    },
  };
}

describe('click on a permission answer', () => {
  it('approves the clicked answer', () => {
    const prompt = shownPrompt();
    prompt.wait(600);
    expect(prompt.click('Allow for this conversation')).toBe(true);
    expect(prompt.decide).toHaveBeenCalledWith('allowOnce');
  });

  it('ignores a click that was already on its way when the prompt appeared', () => {
    const prompt = shownPrompt();
    prompt.click('Allow for this conversation');
    expect(prompt.decide).not.toHaveBeenCalled();
  });

  it('does nothing for a click on the command', () => {
    const prompt = shownPrompt();
    prompt.wait(600);
    prompt.click('echo 1 Allow');
    prompt.click('Run this command?');
    expect(prompt.decide).not.toHaveBeenCalled();
  });
});

describe('click on a saved session', () => {
  function sessionList() {
    const onSelect = vi.fn(async () => undefined);
    const session = (sessionId: string, title: string) => ({
      sessionId,
      title,
      agentName: 'alran',
      workspaceDir: '/workspace',
      updatedAt: 1_000,
    });
    const manager = new TuiSessionManager({
      // Two of them read exactly alike on screen.
      sessions: [session('a', 'fix the build'), session('b', 'twin'), session('c', 'twin')],
      workspaceDir: '/workspace',
      now: () => 2_000,
      onSelect,
      onNew: vi.fn(async () => undefined),
      onRename: vi.fn(async (sessionId: string) => ({ sessionId })),
      onSetArchived: vi.fn(async () => undefined),
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    const lines = manager.render(100).map((line) => stripVTControlCharacters(line));
    return { manager, onSelect, lines };
  }

  it('switches to the clicked session, also between two that read alike', () => {
    const { manager, onSelect, lines } = sessionList();
    const second = lines.findIndex(
      (line, row) => line.includes('twin') && lines[row - 1]?.includes('twin'),
    );
    expect(manager.handleMouse({ ...CLICK, x: 5, y: second })).toBe(true);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('c', false);
  });

  it('ignores a click beside the list', () => {
    const { manager, onSelect } = sessionList();
    expect(manager.handleMouse({ ...CLICK, x: 5, y: 0 })).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('click on a tool row', () => {
  function view() {
    return new TranscriptView(() => [
      createTranscriptCell({
        id: 'call-1',
        kind: 'tool',
        status: 'succeeded',
        title: 'bash',
        content: '{"command":"seq 3"}',
        detail: 'first output line\nsecond output line',
        createdAtMs: 1,
      }),
    ]);
  }
  const text = (lines: readonly string[]) => stripVTControlCharacters(lines.join('\n'));

  it('opens that row and closes it again', () => {
    const transcript = view();
    const closed = transcript.render(80);
    expect(text(closed)).not.toContain('second output line');

    expect(transcript.toggleRow(0)).toBe('opened');
    expect(text(transcript.render(80))).toContain('second output line');

    expect(transcript.toggleRow(0)).toBe('closed');
    expect(transcript.render(80)).toEqual(closed);
  });

  it('folds a row that already shows everything', () => {
    const transcript = new TranscriptView(() => [
      createTranscriptCell({
        id: 'call-2',
        kind: 'tool',
        status: 'succeeded',
        title: 'bash',
        content: '{"command":"seq 3"}',
        detail: 'only line',
        createdAtMs: 1,
      }),
    ], { displayModes: { revision: 0, resolveMainDisplayMode: () => 'expanded', mainMode: 'detailed' } });
    expect(text(transcript.render(80))).toContain('only line');
    expect(transcript.toggleRow(0)).toBe('closed');
    expect(text(transcript.render(80))).not.toContain('only line');
    expect(transcript.toggleRow(0)).toBe('opened');
    expect(text(transcript.render(80))).toContain('only line');
  });

  it('ignores a row that is no tool row', () => {
    const transcript = view();
    transcript.render(80);
    expect(transcript.toggleRow(7)).toBeUndefined();
  });
});

describe('a place in the conversation', () => {
  it('is found again after a change of width', () => {
    const transcript = new TranscriptView(() =>
      Array.from({ length: 12 }, (_, index) =>
        createTranscriptCell({
          id: `answer-${index}`,
          kind: 'assistant',
          status: 'succeeded',
          content: `entry ${index} ${'many words that wrap differently '.repeat(4)}`,
          createdAtMs: index,
        }),
      ),
    );
    const wide = transcript.render(100).map((line) => stripVTControlCharacters(line));
    const anchor = transcript.anchorAt(wide.findIndex((line) => line.includes('entry 7')))!;

    const narrow = transcript.render(40).map((line) => stripVTControlCharacters(line));
    expect(narrow[transcript.rowOf(anchor)!]).toContain('entry 7');
  });
});

describe('what a permission prompt says', () => {
  it('names the cause without internal wording and marks one row once', () => {
    const picker = new TuiPermissionPicker(
      {
        requestId: 'r1',
        toolName: 'bash',
        toolInput: '{"command":"chmod 700 data"}',
        reason:
          'Needs confirmation: bash subcommand decision for "chmod 700 data". Needs confirmation: SOFT permission-change: chmod with broad permissions',
      },
      vi.fn(),
      vi.fn(),
    );
    const screen = stripVTControlCharacters(picker.render(120).join('\n'));
    expect(screen).toContain('Why · permission-change: chmod with broad permissions');
    expect(screen).not.toContain('subcommand decision');
    expect(screen).not.toContain('› ›');
  });
});

describe('a heading in an answer', () => {
  it('shows without its Markdown marks', () => {
    const transcript = new TranscriptView(() => [
      createTranscriptCell({
        id: 'answer',
        kind: 'assistant',
        status: 'succeeded',
        content: '### What changed\n\ntext',
        createdAtMs: 1,
      }),
    ]);
    const screen = stripVTControlCharacters(transcript.render(80).join('\n'));
    expect(screen).toContain('What changed');
    expect(screen).not.toContain('###');
  });
});
