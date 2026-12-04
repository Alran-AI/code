import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { TuiDiffOverviewPanel } from '../../src/tui/features/diff/panel.js';
import { createTranscriptCell } from '../../src/tui/transcript/model.js';
import type { TuiStructuredPreviewState } from '../../src/types/runtime-models.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';

const DIFF_TRAIN_A = `@@ -1,2 +1,3 @@
 import torch
+import torch.nn as nn
 def loss():
     return 0.0
`;
const DIFF_TRAIN_B = `@@ -3,2 +3,2 @@
 def loss():
-    return 0.0
+    return torch.nn.functional.binary_cross_entropy(a, b)
`;
const DIFF_CONFIG = `@@ -1,1 +1,2 @@
 workers: 4
+threads: 8
`;

function editCell(
  id: string,
  path: string,
  diff: string,
  addedLines: number,
  removedLines: number,
  state: TuiStructuredPreviewState = 'applied',
) {
  return createTranscriptCell({
    id,
    kind: 'tool',
    status: 'succeeded',
    content: diff,
    createdAtMs: 1,
    title: `Edit ${path}`,
    structuredPreview: {
      schemaVersion: 1,
      state,
      blocks: [{ kind: 'diff', path, diff, addedLines, removedLines, truncated: false }],
    },
  });
}

function plainStore() {
  return new TranscriptStore([
    createTranscriptCell({
      id: 'assistant',
      kind: 'assistant',
      status: 'succeeded',
      content: 'Working on the training loop.',
      createdAtMs: 0,
    }),
  ]);
}

function rendered(panel: TuiDiffOverviewPanel): string {
  return stripVTControlCharacters(panel.renderViewport(100, 30).join('\n'));
}

describe('TuiDiffOverviewPanel', () => {
  it('aggregates per-file diffs and shows real +/− statistics', () => {
    const store = new TranscriptStore([
      editCell('a', 'train.py', DIFF_TRAIN_A, 10, 2),
      editCell('b', 'train.py', DIFF_TRAIN_B, 5, 1),
      editCell('c', 'config.yaml', DIFF_CONFIG, 1, 0),
    ]);
    const panel = new TuiDiffOverviewPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    const out = rendered(panel);

    expect(out).toContain('train.py');
    expect(out).toContain('config.yaml');
    // train.py aggregates two edits: +15 −3, labeled as 2 changes.
    expect(out).toContain('+15');
    expect(out).toContain('−3');
    expect(out).toContain('2 changes');
    expect(out).toContain('+1');
    // Header totals across both files: +16 −3.
    expect(out).toContain('2 files');
    expect(out).toContain('+16');
  });

  it('shows an empty state when the Session has no file changes', () => {
    const panel = new TuiDiffOverviewPanel({
      source: plainStore(),
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    const out = rendered(panel);
    expect(out).toContain('No file changes');
  });

  it('renders the actual diff with state when a file is expanded', () => {
    const store = new TranscriptStore([editCell('a', 'train.py', DIFF_TRAIN_A, 10, 2)]);
    const panel = new TuiDiffOverviewPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });

    const collapsed = rendered(panel);
    expect(collapsed).not.toContain('binary_cross_entropy');
    expect(collapsed).not.toContain('import torch.nn as nn');

    panel.handleInput('\r'); // expand selected file
    const expanded = rendered(panel);
    expect(expanded).toContain('import torch.nn as nn');
    expect(expanded).toContain('Applied');
    // Collapsing again hides the diff body.
    panel.handleInput('\r');
    expect(rendered(panel)).not.toContain('import torch.nn as nn');
  });

  it('navigates the file list with arrow keys', () => {
    const store = new TranscriptStore([
      editCell('a', 'train.py', DIFF_TRAIN_A, 10, 2),
      editCell('b', 'config.yaml', DIFF_CONFIG, 1, 0),
    ]);
    const panel = new TuiDiffOverviewPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });

    // First entry selected: marked with '>', applied marker, collapsed caret.
    expect(rendered(panel)).toContain('> ✓ ▸ train.py');

    panel.handleInput('\x1b[B'); // down
    expect(rendered(panel)).toContain('> ✓ ▸ config.yaml');

    panel.handleInput('\x1b[A'); // up
    expect(rendered(panel)).toContain('> ✓ ▸ train.py');
  });

  it('copies the selected file diff to the clipboard', async () => {
    const writeClipboardText = vi.fn(async (_text: string) => undefined);
    const store = new TranscriptStore([
      editCell('a', 'train.py', DIFF_TRAIN_A, 10, 2),
      editCell('b', 'config.yaml', DIFF_CONFIG, 1, 0),
    ]);
    const panel = new TuiDiffOverviewPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
      writeClipboardText,
    });
    panel.handleInput('c');
    await vi.waitFor(() => expect(writeClipboardText).toHaveBeenCalledOnce());
    expect(writeClipboardText.mock.calls[0]?.[0]).toContain('import torch.nn as nn');
    // Only the selected (first) file is copied, not the other one.
    expect(writeClipboardText.mock.calls[0]?.[0]).not.toContain('threads: 8');
  });

  it('tracks new file changes added to the live store', () => {
    const store = new TranscriptStore([editCell('a', 'train.py', DIFF_TRAIN_A, 10, 2)]);
    const panel = new TuiDiffOverviewPanel({
      source: store,
      onCancel: vi.fn(),
      requestRender: vi.fn(),
    });
    expect(rendered(panel)).not.toContain('config.yaml');

    store.upsert(
      createTranscriptCell({
        id: 'c',
        kind: 'tool',
        status: 'succeeded',
        content: DIFF_CONFIG,
        createdAtMs: 2,
        title: 'Edit config.yaml',
        structuredPreview: {
          schemaVersion: 1,
          state: 'applied',
          blocks: [{ kind: 'diff', path: 'config.yaml', diff: DIFF_CONFIG, addedLines: 1, removedLines: 0, truncated: false }],
        },
      }),
    );
    const out = rendered(panel);
    expect(out).toContain('config.yaml');
    expect(out).toContain('2 files');
  });

  it('marks unapplied changes and closes on escape', () => {
    const onCancel = vi.fn();
    const store = new TranscriptStore([editCell('a', 'train.py', DIFF_TRAIN_A, 10, 2, 'not-applied')]);
    const panel = new TuiDiffOverviewPanel({
      source: store,
      onCancel,
      requestRender: vi.fn(),
    });
    const out = rendered(panel);
    expect(out).toContain('×');
    expect(onCancel).not.toHaveBeenCalled();

    panel.handleInput('\x1b');
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
