import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { TranscriptPresentationController } from '../../src/tui/transcript/presentation/state.js';
import { createTranscriptCell } from '../../src/tui/transcript/model.js';
import type { TranscriptCell } from '../../src/tui/transcript/model.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';
import { TranscriptView } from '../../src/tui/transcript/view.js';

const TURN = 'turn-1';

function tool(
  id: string,
  title: string,
  status: 'pending' | 'running' | 'succeeded' | 'failed',
  content: string,
  extra: Partial<Parameters<typeof createTranscriptCell>[0]> = {},
): TranscriptCell {
  return createTranscriptCell({
    id,
    kind: 'tool',
    status,
    content,
    createdAtMs: 1,
    turnId: TURN,
    title,
    ...extra,
  });
}

function shell(id: string, command: string, status: 'pending' | 'running' | 'succeeded' | 'failed' = 'succeeded') {
  return tool(id, 'bash', status, JSON.stringify({ command }));
}

function read(id: string, path: string, status: 'pending' | 'running' | 'succeeded' | 'failed' = 'succeeded') {
  return tool(id, 'read', status, JSON.stringify({ path }));
}

function edit(
  id: string,
  path: string,
  addedLines: number,
  removedLines: number,
  status: 'pending' | 'running' | 'succeeded' | 'failed' = 'succeeded',
) {
  const diff = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,1 +1,${addedLines + 1} @@`,
    `-old line`,
    ...Array.from({ length: addedLines }, (_, index) => `+added line ${index + 1}`),
  ].join('\n');
  return tool(id, 'edit', status, JSON.stringify({ path }), {
    structuredPreview: {
      schemaVersion: 1,
      state: status === 'succeeded' ? 'applied' : 'proposed',
      blocks: [{ kind: 'diff', path, diff, addedLines, removedLines, truncated: false }],
    },
  });
}

function task(id: string, taskId: string, status: 'pending' | 'running' | 'succeeded' | 'failed' = 'succeeded') {
  return tool(id, 'task', status, JSON.stringify({ task_id: taskId, description: `work ${taskId}` }));
}

function assistant(id: string, content: string) {
  return createTranscriptCell({
    id,
    kind: 'assistant',
    status: 'succeeded',
    content,
    createdAtMs: 1,
    turnId: TURN,
  });
}

function thinking(id: string, content: string, status: 'pending' | 'running' | 'succeeded' = 'running') {
  return createTranscriptCell({
    id,
    kind: 'thinking',
    status,
    content,
    createdAtMs: 1,
    turnId: TURN,
  });
}

function render(view: TranscriptView, width = 100): string {
  return stripVTControlCharacters(view.render(width).join('\n'));
}

/** 1. Three shell commands collapse into one group. */
describe('Case 1 — shell command grouping', () => {
  it('summarizes three shell commands as one group row', () => {
    const view = new TranscriptView(() => [
      shell('s1', 'pnpm install'),
      shell('s2', 'pnpm build'),
      shell('s3', 'pnpm test'),
    ]);
    const out = render(view);
    expect(out).toContain('Ran 3 shell commands');
    // Compact: no full command bodies.
    expect(out).not.toContain('pnpm install');
    expect(out).not.toContain('pnpm build');
    expect(out).not.toContain('pnpm test');
  });
});

/** 2. Multiple file reads group correctly. */
describe('Case 2 — file read grouping', () => {
  it('summarizes multiple reads as one group with the right count', () => {
    const view = new TranscriptView(() => [
      read('r1', 'src/a.ts'),
      read('r2', 'src/b.ts'),
      read('r3', 'src/c.ts'),
    ]);
    const out = render(view);
    expect(out).toContain('Read 3 files');
    expect(out).not.toContain('src/a.ts');
  });
});

/** 3. Multiple file edits group correctly. */
describe('Case 3 — file edit grouping', () => {
  it('summarizes multiple edits as one group row', () => {
    const view = new TranscriptView(() => [
      edit('e1', 'src/a.ts', 3, 1),
      edit('e2', 'src/b.ts', 2, 0),
      edit('e3', 'src/c.ts', 1, 1),
    ]);
    const out = render(view);
    expect(out).toContain('Edited 3 files');
    expect(out).not.toContain('src/a.ts');
  });
});

/** 4. Diff statistics match the actual diff. */
describe('Case 4 — diff statistics accuracy', () => {
  it('aggregates +/− across the edits to match the real diffs', () => {
    const view = new TranscriptView(() => [
      edit('e1', 'src/a.ts', 48, 8),
      edit('e2', 'src/b.ts', 0, 4),
    ]);
    const out = render(view);
    expect(out).toContain('Edited 2 files');
    expect(out).toContain('+48');
    expect(out).toContain('-12');
  });
});

/** 5. Expanding a group reveals every original event. */
describe('Case 5 — expansion shows all original events', () => {
  it('expanding the shell group in compact mode lists each command', () => {
    const controller = new TranscriptPresentationController();
    const view = new TranscriptView(
      () => [shell('s1', 'pnpm install'), shell('s2', 'pnpm build'), shell('s3', 'pnpm test')],
      { displayModes: controller },
    );
    expect(render(view)).not.toContain('pnpm install');

    controller.toggleGroup('s1'); // group key = id of the first cell
    const expanded = render(view);
    expect(expanded).toContain('pnpm install');
    expect(expanded).toContain('pnpm build');
    expect(expanded).toContain('pnpm test');
  });
});

/** 6. Collapsing changes presentation, never execution. */
describe('Case 6 — collapse does not affect execution', () => {
  it('toggling expansion leaves the stored cells untouched', () => {
    const controller = new TranscriptPresentationController();
    const cells = [shell('s1', 'pnpm install', 'succeeded'), shell('s2', 'pnpm build', 'succeeded')];
    const view = new TranscriptView(() => cells, { displayModes: controller });
    render(view);
    controller.toggleGroup('s1');
    render(view);
    controller.toggleGroup('s1');
    render(view);

    expect(cells[0].status).toBe('succeeded');
    expect(cells[1].status).toBe('succeeded');
    expect(cells[0].content).toBe(JSON.stringify({ command: 'pnpm install' }));
    expect(controller.isGroupExpanded('s1')).toBe(false);
  });
});

/** 7. Live output updates correctly as a running command settles. */
describe('Case 7 — live output updates', () => {
  it('relabels the group when a running command completes', () => {
    const store = new TranscriptStore([shell('s1', 'pnpm install', 'running'), shell('s2', 'pnpm build', 'succeeded')]);
    const view = new TranscriptView(store);
    expect(render(view)).toContain('Running 2 shell commands');

    store.upsert({ id: 's1', status: 'succeeded' });
    expect(render(view)).toContain('Ran 2 shell commands');
  });
});

/** 8. Failed commands are immediately recognizable. */
describe('Case 8 — failed commands are visible', () => {
  it('flags a failed command in the group header', () => {
    const view = new TranscriptView(() => [
      shell('s1', 'pnpm install'),
      shell('s2', 'pnpm build', 'failed'),
      shell('s3', 'pnpm test'),
    ]);
    const out = render(view);
    expect(out).toContain('Ran 3 shell commands');
    expect(out).toContain('1 failed');
  });
});

/** 9. Agent progress messages remain visible. */
describe('Case 9 — agent messages stay prominent', () => {
  it('keeps assistant prose visible between grouped tool calls', () => {
    const view = new TranscriptView(() => [
      assistant('a1', 'Phase 1 is running. I will check whether the training can speed up.'),
      shell('s1', 'python train.py'),
      shell('s2', 'python train.py --fast'),
      assistant('a2', 'Disabling gradient checkpointing risks OOM, so I will keep the run unchanged.'),
    ]);
    const out = render(view);
    expect(out).toContain('Phase 1 is running.');
    expect(out).toContain('I will keep the run unchanged.');
    expect(out).toContain('Ran 2 shell commands');
  });
});

/** 10. Thinking events are not rendered in the normal stream. */
describe('Case 10 — thinking is hidden', () => {
  it('omits thinking cells from the compact stream', () => {
    const view = new TranscriptView(() => [
      thinking('t1', 'Internal reasoning that must not leak.'),
      shell('s1', 'pnpm test'),
      shell('s2', 'pnpm lint'),
    ]);
    const out = render(view);
    expect(out).not.toContain('Internal reasoning');
    expect(out).not.toMatch(/Thought|Thinking/i);
    expect(out).toContain('Ran 2 shell commands');
  });
});

/** 11. Verbose mode shows individual technical events. */
describe('Case 11 — verbose mode shows individual events', () => {
  it('reveals each command in detailed mode', () => {
    const view = new TranscriptView(() => [
      shell('s1', 'pnpm install'),
      shell('s2', 'pnpm build'),
    ]);
    expect(render(view)).not.toContain('pnpm install');

    view.toggleDetailMode();
    const detailed = render(view);
    expect(detailed).toContain('pnpm install');
    expect(detailed).toContain('pnpm build');
  });
});

/** 12. Normal mode groups the events. */
describe('Case 12 — normal mode groups events', () => {
  it('groups reads and shells into separate groups', () => {
    const view = new TranscriptView(() => [
      read('r1', 'src/a.ts'),
      read('r2', 'src/b.ts'),
      shell('s1', 'pnpm install'),
      shell('s2', 'pnpm build'),
    ]);
    const out = render(view);
    expect(out).toContain('Read 2 files');
    expect(out).toContain('Ran 2 shell commands');
    // Different tool types are kept in separate groups.
    expect(out).not.toContain('Read 2 files\nRan');
  });
});

/** 13. Session restore produces the same grouping. */
describe('Case 13 — restore reproduces grouping', () => {
  it('renders identical grouping from the same durable cells twice', () => {
    const cells = [
      read('r1', 'src/a.ts'),
      read('r2', 'src/b.ts'),
      edit('e1', 'src/a.ts', 5, 2),
      edit('e2', 'src/b.ts', 2, 1),
      shell('s1', 'pnpm test'),
      shell('s2', 'pnpm lint'),
    ];
    const first = render(new TranscriptView(() => cells));
    const restored = render(new TranscriptView(() => cells.map((cell) => ({ ...cell }))));
    expect(restored).toBe(first);
    expect(restored).toContain('Read 2 files');
    expect(restored).toContain('Edited 2 files');
    expect(restored).toContain('Ran 2 shell commands');
  });
});

/** 14. Parallel background tasks stay separated. */
describe('Case 14 — background tasks stay separated', () => {
  it('keeps distinct tasks as individually addressable entries', () => {
    const controller = new TranscriptPresentationController();
    const view = new TranscriptView(
      () => [task('t1', 'bg_alpha'), task('t2', 'bg_beta')],
      { displayModes: controller },
    );
    expect(render(view)).toContain('Started 2 background tasks');

    controller.toggleGroup('t1');
    const expanded = render(view);
    // Both tasks remain individually visible and distinguishable.
    expect(expanded).toContain('bg_alpha');
    expect(expanded).toContain('bg_beta');
  });
});

/** 15. Large event volumes stay efficient. */
describe('Case 15 — performance under volume', () => {
  it('folds hundreds of tool calls into a bounded number of render units', () => {
    const cells: TranscriptCell[] = [];
    for (let turn = 0; turn < 30; turn += 1) {
      const turnId = `turn-${turn}`;
      for (let index = 0; index < 10; index += 1) {
        cells.push(
          tool(
            `s-${turn}-${index}`,
            'bash',
            'succeeded',
            JSON.stringify({ command: `pnpm run job-${turn}-${index}` }),
            { turnId },
          ),
        );
      }
    }
    const view = new TranscriptView(() => cells);
    const out = render(view, 100);

    // Each turn's ten shell calls collapse into a single grouped row.
    expect(out).toContain('Ran 10 shell commands');
    const snapshot = view.getPerformanceSnapshot();
    // 300 source cells collapse to at most one unit per turn, so rendered units
    // stay far below the raw event count.
    expect(snapshot.projectedCells).toBeGreaterThan(0);
    expect(snapshot.renderedUnits).toBeLessThan(300);
  });
});
