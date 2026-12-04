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

function user(id: string, content: string): TranscriptCell {
  return createTranscriptCell({
    id,
    kind: 'user',
    status: 'succeeded',
    content,
    createdAtMs: 1,
    turnId: TURN,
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
});
