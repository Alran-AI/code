import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createTranscriptCell } from '../../src/tui/transcript/model.js';
import type { TranscriptCell } from '../../src/tui/transcript/model.js';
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

function assistant(id: string, content: string, extra: Partial<Parameters<typeof createTranscriptCell>[0]> = {}) {
  return createTranscriptCell({
    id,
    kind: 'assistant',
    status: 'succeeded',
    content,
    createdAtMs: 1,
    turnId: TURN,
    ...extra,
  });
}

function thinking(id: string, content: string): TranscriptCell {
  return createTranscriptCell({
    id,
    kind: 'thinking',
    status: 'running',
    content,
    createdAtMs: 1,
    turnId: TURN,
  });
}

function user(
  id: string,
  content: string,
  extra: Partial<Parameters<typeof createTranscriptCell>[0]> = {},
): TranscriptCell {
  return createTranscriptCell({
    id,
    kind: 'user',
    status: 'succeeded',
    content,
    createdAtMs: 1,
    turnId: TURN,
    ...extra,
  });
}

function preamble(
  id: string,
  content: string,
  extra: Partial<Parameters<typeof createTranscriptCell>[0]> = {},
): TranscriptCell {
  return createTranscriptCell({
    id,
    kind: 'assistant-preamble',
    status: 'succeeded',
    content,
    createdAtMs: 1,
    turnId: TURN,
    ...extra,
  });
}

function shell(id: string, command: string): TranscriptCell {
  return tool(id, 'bash', 'succeeded', JSON.stringify({ command }));
}

function read(id: string, path: string): TranscriptCell {
  return tool(id, 'read', 'succeeded', JSON.stringify({ path }));
}

function edit(id: string, path: string): TranscriptCell {
  return tool(id, 'edit', 'succeeded', JSON.stringify({ path }));
}

/** The rendered frame as trimmed lines, with blank lines kept as `''`. */
function shape(cells: readonly TranscriptCell[], width = 80): string[] {
  const lines = stripVTControlCharacters(new TranscriptView(() => cells).render(width).join('\n')).split('\n');
  return lines.map((line) => line.trim());
}

describe('transcript spacing', () => {
  it('hangs same-turn tool groups directly under the assistant message', () => {
    const lines = shape([
      assistant('a1', 'Gut, ich lese die Goal-Module.'),
      shell('s1', 'ls packages'),
      shell('s2', 'pwd'),
    ]);
    expect(lines).toEqual(['● Gut, ich lese die Goal-Module.', '└ • Ran 2 shell commands']);
  });

  it('keeps read and edit groups glued under the message, one gap per block', () => {
    const lines = shape([
      assistant('a1', 'Ich lese die Kern-Files parallel.'),
      read('r1', 'a.ts'),
      read('r2', 'b.ts'),
      read('r3', 'c.ts'),
      assistant('a2', 'Jetzt passe ich die Files an.'),
      edit('e1', 'x.ts'),
      edit('e2', 'y.ts'),
      assistant('a3', 'Fertig.'),
    ]);
    expect(lines).toEqual([
      '● Ich lese die Kern-Files parallel.',
      '└ • Read 3 files',
      '',
      '● Jetzt passe ich die Files an.',
      '└ • Edited 2 files',
      '',
      '● Fertig.',
    ]);
  });

  it('keeps thinking steps glued under the message that introduced them', () => {
    const lines = shape([
      assistant('a1', 'Ich überlege kurz.'),
      thinking('t1', 'hmm, goal flow'),
      shell('s1', 'ls'),
      shell('s2', 'pwd'),
    ]);
    expect(lines.filter((line) => line !== '')).toEqual([
      '● Ich überlege kurz.',
      '└ • Ran 2 shell commands',
    ]);
    expect(lines.indexOf('● Ich überlege kurz.')).toBe(0);
    const messageIndex = lines.indexOf('● Ich überlege kurz.');
    const toolIndex = lines.findIndex((line) => line.startsWith('└ •'));
    expect(toolIndex - messageIndex).toBeLessThanOrEqual(2);
  });

  it('does not double-space after the submitted prompt', () => {
    const lines = shape([user('u1', 'schau mal'), assistant('a1', 'Alles klar.')]);
    const messageIndex = lines.findIndex((line) => line.startsWith('›'));
    const replyIndex = lines.findIndex((line) => line.startsWith('●'));
    expect(messageIndex).toBeGreaterThanOrEqual(0);
    expect(replyIndex).toBeGreaterThan(messageIndex);
    // Exactly the prompt's own bottom padding separates the two — no extra gap.
    expect(lines.slice(messageIndex + 1, replyIndex)).toEqual(['']);
  });

  it('hangs same-turn execution steps directly under the submitted prompt', () => {
    // A turn that opens with tools (no preamble) must not insert its own gap
    // after the prompt — the steps hang under it like the first reply does.
    const lines = shape([
      user('u1', 'schau dir bitte das repo an'),
      shell('s1', 'ls packages'),
      shell('s2', 'pwd'),
    ]);
    const messageIndex = lines.findIndex((line) => line.startsWith('›'));
    const toolIndex = lines.findIndex((line) => line.startsWith('└ •'));
    expect(messageIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeGreaterThan(messageIndex);
    expect(lines.slice(messageIndex + 1, toolIndex)).toEqual(['']);
  });

  it('hangs execution under the prompt when the turn opens with thinking', () => {
    const lines = shape([
      user('u1', 'schau mal'),
      thinking('t1', 'hmm, goal flow'),
      shell('s1', 'ls'),
      shell('s2', 'pwd'),
    ]);
    const messageIndex = lines.findIndex((line) => line.startsWith('›'));
    const toolIndex = lines.findIndex((line) => line.startsWith('└ •'));
    expect(lines.slice(messageIndex + 1, toolIndex)).toEqual(['']);
  });

  it('does not glue a prompt to execution steps of a different turn', () => {
    const lines = shape([
      user('u1', 'schau mal', { turnId: 'turn-0' }),
      shell('s1', 'ls'),
      shell('s2', 'pwd'),
    ]);
    const messageIndex = lines.findIndex((line) => line.startsWith('›'));
    const toolIndex = lines.findIndex((line) => line.startsWith('└ •'));
    // Prompt bottom padding plus the regular separator.
    expect(lines.slice(messageIndex + 1, toolIndex)).toEqual(['', '']);
  });

  it('keeps a gap after the prompt when the next block is not execution or a reply', () => {
    const finalSummary = createTranscriptCell({
      id: 'f1',
      kind: 'final-summary',
      status: 'succeeded',
      content: 'Zusammenfassung des Turns.',
      createdAtMs: 1,
      turnId: TURN,
    });
    const lines = shape([user('u1', 'schau mal'), finalSummary]);
    const messageIndex = lines.findIndex((line) => line.startsWith('›'));
    const summaryIndex = lines.findIndex((line) => line.includes('Zusammenfassung'));
    expect(lines.slice(messageIndex + 1, summaryIndex)).toEqual(['', '']);
  });

  it('keeps a gap between two assistant messages without tools between them', () => {
    const lines = shape([assistant('a1', 'Erster Abschnitt.'), assistant('a2', 'Zweiter Abschnitt.')]);
    expect(lines).toEqual(['● Erster Abschnitt.', '', '● Zweiter Abschnitt.']);
  });

  it('keeps a gap before a block that is not an execution step', () => {
    const finalSummary = createTranscriptCell({
      id: 'f1',
      kind: 'final-summary',
      status: 'succeeded',
      content: 'Zusammenfassung des Turns.',
      createdAtMs: 1,
      turnId: TURN,
    });
    const lines = shape([assistant('a1', 'Gut, ich lese die Module.'), finalSummary]);
    expect(lines).toEqual(['● Gut, ich lese die Module.', '', expect.any(String)]);
  });

  it('puts the bullet on the first visible line when the message starts with a blank line', () => {
    const lines = shape([assistant('a1', '\nGut, ich lese die Module.'), shell('s1', 'ls'), shell('s2', 'pwd')]);
    expect(lines).toEqual(['● Gut, ich lese die Module.', '└ • Ran 2 shell commands']);
  });

  it('renders no empty bullet row while a streamed message has no visible text yet', () => {
    const streaming = assistant('a1', '\n\n', { status: 'running' });
    const lines = stripVTControlCharacters(new TranscriptView(() => [streaming]).render(80).join('\n'))
      .split('\n')
      .map((line) => line.trim());
    expect(lines.filter(Boolean)).toEqual([]);
  });

  it('does not glue a message to execution steps of a different turn', () => {
    const lines = shape([
      assistant('a1', 'Turn eins.', { turnId: 'turn-0' }),
      shell('s1', 'ls'),
      shell('s2', 'pwd'),
    ]);
    expect(lines).toEqual(['● Turn eins.', '', '└ • Ran 2 shell commands']);
  });

  it('keeps a trailing-newline message glued to its same-turn tool group', () => {
    // Real model messages routinely end with "\n\n"; the dangling blank row
    // must not separate the message from the execution steps it introduced.
    const lines = shape([
      assistant('a1', '\n\nDie Suche hat wegen der Repository-Größe Timeout. Lass mich gezielter suchen.\n\n'),
      shell('s1', 'ls packages'),
      shell('s2', 'pwd'),
    ]);
    expect(lines).toEqual([
      '● Die Suche hat wegen der Repository-Größe Timeout. Lass mich gezielter suchen.',
      '└ • Ran 2 shell commands',
    ]);
  });

  it('drops multiple trailing newlines the same way', () => {
    const lines = shape([
      assistant('a1', '\n\nLet me search the workspace for information about this feature.\n\n\n\n'),
      shell('s1', 'ls'),
      shell('s2', 'pwd'),
    ]);
    expect(lines).toEqual(['● Let me search the workspace for information about this feature.', '└ • Ran 2 shell commands']);
  });

  it('keeps internal blank lines and drops only the trailing one', () => {
    const lines = shape([assistant('a1', '\n\nErste Zeile.\n\nZweite Zeile.\n\n')]);
    expect(lines).toEqual(['● Erste Zeile.', '', 'Zweite Zeile.']);
  });

  it('renders nothing for a streamed message that is only blank lines', () => {
    const streaming = assistant('a1', '\n\n\n\n', { status: 'running' });
    const lines = stripVTControlCharacters(new TranscriptView(() => [streaming]).render(80).join('\n'))
      .split('\n')
      .map((line) => line.trim());
    expect(lines.filter(Boolean)).toEqual([]);
  });

  it('keeps the blank separator between prose and delivered assets', () => {
    const lines = shape([
      assistant(
        'a1',
        [
          'Done.',
          '<deliver-assets>',
          '<media src="/workspace/chart.png" caption="Chart" />',
          '</deliver-assets>',
        ].join('\n'),
      ),
    ]);
    const bulletIndex = lines.findIndex((line) => line.startsWith('●'));
    const receiptIndex = lines.findIndex((line) => line.includes('chart.png'));
    expect(bulletIndex).toBeGreaterThanOrEqual(0);
    expect(receiptIndex).toBeGreaterThan(bulletIndex);
    expect(lines.slice(bulletIndex + 1, receiptIndex)).toEqual(['']);
    expect(lines[lines.length - 1]).not.toBe('');
  });

  it('glues same-turn execution steps under a plan preamble', () => {
    const lines = shape([
      preamble('p1', 'Let me search the workspace first.'),
      shell('s1', 'ls packages'),
      shell('s2', 'pwd'),
    ]);
    expect(lines).toEqual(['● Let me search the workspace first.', '└ • Ran 2 shell commands']);
  });

  it('does not glue a preamble to execution steps of a different turn', () => {
    const lines = shape([
      preamble('p1', 'Let me search the workspace first.', { turnId: 'turn-0' }),
      shell('s1', 'ls'),
      shell('s2', 'pwd'),
    ]);
    expect(lines).toEqual(['● Let me search the workspace first.', '', '└ • Ran 2 shell commands']);
  });
});
