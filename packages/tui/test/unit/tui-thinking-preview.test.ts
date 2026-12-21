import { stripVTControlCharacters } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as textLayout from '../../src/tui/engine/utils.js';
import { TuiTranscriptPanel } from '../../src/tui/features/transcript/panel.js';
import { formatTuiTranscriptMarkdown } from '../../src/tui/transcript/export.js';
import { createTranscriptCell } from '../../src/tui/transcript/model.js';
import { TranscriptPresentationController } from '../../src/tui/transcript/presentation/state.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';
import { TranscriptView } from '../../src/tui/transcript/view.js';

function thinkingStore(
  content: string,
  status: 'pending' | 'running' | 'failed' | 'succeeded' = 'running',
) {
  return new TranscriptStore([
    createTranscriptCell({ id: 'thinking', kind: 'thinking', status, content, createdAtMs: 1 }),
  ]);
}

describe('Thinking activity', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['assistant', 'thinking'] as const)(
    'sanitizes %s in the expanded transcript inspector',
    (kind) => {
      const control = '\x1b]52;c;U1lOVEhFVElD\x07';
      const store = new TranscriptStore([
        createTranscriptCell({
          id: 'untrusted-inspector',
          kind,
          status: 'succeeded',
          content: `${control}\x1b[8mVisible text\x1b[0m`,
          createdAtMs: 1,
        }),
      ]);
      const panel = new TuiTranscriptPanel({
        source: store,
        onCancel: () => undefined,
        requestRender: () => undefined,
      });
      panel.handleInput('\u000f');
      const rendered = panel.render(100).join('\n');
      expect(rendered).not.toContain(control);
      expect(rendered).not.toContain('\x1b[8m');
      expect(stripVTControlCharacters(rendered)).toContain('Visible text');
    },
  );

  it('keeps internal reasoning out of the normal stream without dropping the original event', () => {
    const content = 'Internal reasoning step one.\nInternal reasoning step two.';
    const store = thinkingStore(content, 'succeeded');
    const view = new TranscriptView(store);
    const rendered = stripVTControlCharacters(view.render(1_000).join('\n'));

    expect(rendered).not.toContain('Internal reasoning');
    expect(rendered).not.toMatch(/Thought|Thinking/i);
    // The durable cell keeps the full original content.
    expect(store.get('thinking')?.content).toBe(content);
  });

  it.each([
    ['running', 'Thinking…'],
    ['succeeded', 'Thought'],
    ['failed', 'Thought'],
  ] as const)(
    'verbose mode renders no thinking transcript line at all (%s)',
    (status, label) => {
      const content = `Private reasoning ${'detail\n'.repeat(200)}`;
      const store = thinkingStore(content, status);
      const view = new TranscriptView(store, {
        displayModes: new TranscriptPresentationController({ initialMode: 'detailed' }),
      });
      const rendered = stripVTControlCharacters(view.render(1_000).join('\n'));

      expect(rendered).not.toContain(label);
      expect(rendered).not.toContain('Private reasoning');
      expect(store.get('thinking')?.content).toBe(content);
    },
  );

  it('keeps streaming reasoning in the store while the stream stays quiet', () => {
    const store = thinkingStore('Original reasoning\n');
    const view = new TranscriptView(store);
    let fullContent = store.get('thinking')!.content;
    for (const index of [1, 2, 3]) {
      const delta = `${'A previous reasoning line.\n'.repeat(4_000)}Latest step ${index}`;
      fullContent += delta;
      store.queueTextDelta('thinking', delta);
      store.flushTextDeltas(index + 1);
      const rendered = stripVTControlCharacters(view.render(1_000).join('\n'));

      expect(rendered).not.toContain('Original reasoning');
      expect(rendered).not.toContain(`Latest step ${index}`);
      expect(rendered).not.toMatch(/Thought|Thinking/i);
      expect(store.length).toBe(1);
      expect(store.get('thinking')?.content).toBe(fullContent);
    }
  });

  it('keeps Unicode intact when the inspector expands long reasoning', () => {
    const content = `${'中'.repeat(1_999)}🙂new content`;
    const store = thinkingStore(content, 'succeeded');
    const wrap = vi.spyOn(textLayout, 'wrapTextWithAnsi');
    const panel = new TuiTranscriptPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    panel.handleInput('\u000f');
    panel.render(80);
    for (const [text] of wrap.mock.calls) {
      expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
    }
    expect(store.get('thinking')?.content).toBe(content);
  });

  it('toggles between compact and detailed views; the inspector still searches and copies reasoning', async () => {
    const content = `Original reasoning\n${'intermediate step\n'.repeat(300)}Latest reasoning`;
    const store = thinkingStore(content, 'succeeded');
    const view = new TranscriptView(store, {
      displayModes: new TranscriptPresentationController(),
    });
    const exportedBefore = formatTuiTranscriptMarkdown(store);

    const compactRender = stripVTControlCharacters(view.render(80).join('\n'));
    expect(compactRender).not.toContain('Original reasoning');
    expect(compactRender).not.toContain('Latest reasoning');

    expect(view.toggleDetailMode()).toBe('detailed');
    const detailedRender = stripVTControlCharacters(view.render(80).join('\n'));
    // Thinking has no transcript line in any display mode.
    expect(detailedRender).not.toMatch(/Thought|Thinking/i);
    expect(detailedRender).not.toContain('Original reasoning');
    expect(detailedRender).not.toContain('Latest reasoning');

    expect(view.toggleDetailMode()).toBe('compact');
    expect(stripVTControlCharacters(view.render(80).join('\n'))).not.toContain('Original reasoning');

    const writeClipboardText = vi.fn(async (_text: string) => undefined);
    const panel = new TuiTranscriptPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
      writeClipboardText,
    });
    panel.handleInput('/');
    panel.handleInput('Original reasoning');
    panel.handleInput('\r');
    expect(panel.render(80).join('\n')).toContain('1 match');
    panel.handleInput('\u000f'); // Ctrl+O expands all blocks in the inspector.
    panel.render(80);
    panel.handleInput('c');
    await vi.waitFor(() => expect(writeClipboardText).toHaveBeenCalledOnce());
    expect(writeClipboardText.mock.calls[0]?.[0]).toContain(content);
    expect(store.get('thinking')?.content).toBe(content);
    // Export keeps its existing policy (thinking is not included).
    expect(formatTuiTranscriptMarkdown(store)).toBe(exportedBefore);
  });
});
