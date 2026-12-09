import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { TuiTranscriptPanel } from '../../../../src/tui/features/transcript/panel.js';
import { createTranscriptCell } from '../../../../src/tui/transcript/model.js';
import { TranscriptStore } from '../../../../src/tui/transcript/store.js';

function text(panel: TuiTranscriptPanel): string {
  return stripVTControlCharacters(panel.render(80).join('\n'));
}

describe('TuiTranscriptPanel expanded user text', () => {
  it('shows an expanded user prompt literally instead of as Markdown', () => {
    const store = new TranscriptStore([
      createTranscriptCell({
        id: 'user-literal',
        turnId: 'turn-1',
        kind: 'user',
        status: 'succeeded',
        content: 'delete __pycache__\n> keep this marker\nand 2 * 3',
        createdAtMs: 1,
      }),
    ]);
    const panel = new TuiTranscriptPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });

    panel.handleInput('\r');

    const rendered = text(panel);
    expect(rendered).toContain('│ delete __pycache__');
    expect(rendered).toContain('│ > keep this marker');
    expect(rendered).toContain('│ and 2 * 3');
  });
});

describe('TuiTranscriptPanel attention marking', () => {
  it('marks warning/error/local-notice block headings with ∷ and leaves assistant blocks unmarked', () => {
    const store = new TranscriptStore([
      createTranscriptCell({ id: 'pw', turnId: 't', kind: 'warning', status: 'succeeded', content: 'panel warning', createdAtMs: 1 }),
      createTranscriptCell({ id: 'pe', turnId: 't', kind: 'error', status: 'failed', content: 'panel error', createdAtMs: 2 }),
      createTranscriptCell({ id: 'pn', turnId: 't', kind: 'final-summary', status: 'succeeded', content: 'panel notice', ephemeral: true, createdAtMs: 3 }),
      createTranscriptCell({ id: 'pa', turnId: 't', kind: 'assistant', status: 'succeeded', content: 'panel assistant', createdAtMs: 4 }),
    ]);
    const panel = new TuiTranscriptPanel({ source: store, onCancel: vi.fn(), requestRender: vi.fn() });
    const lines = text(panel).split('\n');
    const heading = (needle: string) => lines.find((l) => l.includes(needle));
        expect(heading('Warning')?.replace(/^\s*│\s*/u,'').trimStart().startsWith('∷')).toBe(true);
    expect(heading('Error')?.replace(/^\s*│\s*/u,'').trimStart().startsWith('∷')).toBe(true);
    expect(heading('Summary')?.replace(/^\s*│\s*/u,'').trimStart().startsWith('∷')).toBe(true);
    expect(heading('Response')?.includes('∷')).toBe(false);
    expect(lines.filter((l) => l.includes('∷')).length).toBeGreaterThanOrEqual(3);
  });
});
