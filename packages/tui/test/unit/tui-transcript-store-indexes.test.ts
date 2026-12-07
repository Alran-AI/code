import { describe, expect, it } from 'vitest';
import { TranscriptStore } from '../../src/tui/transcript/store.js';

describe('TranscriptStore incremental indexes', () => {
  it('keeps kind counts correct without materializing snapshots', () => {
    const transcript = new TranscriptStore([
      { id: 'user-1', kind: 'user', status: 'succeeded', content: 'hello', createdAtMs: 1, updatedAtMs: 1 },
      { id: 'assistant-1', kind: 'assistant', status: 'succeeded', content: 'world', createdAtMs: 2, updatedAtMs: 2 },
      { id: 'user-2', kind: 'user', status: 'succeeded', content: 'again', createdAtMs: 3, updatedAtMs: 3 },
    ]);

    expect(transcript.countByKind('user')).toBe(2);
    expect(transcript.countByKind('assistant')).toBe(1);

    transcript.upsert({ id: 'user-2', kind: 'assistant' });
    expect(transcript.countByKind('user')).toBe(1);
    expect(transcript.countByKind('assistant')).toBe(2);

    expect(transcript.remove('assistant-1')).toBe(true);
    expect(transcript.countByKind('assistant')).toBe(1);
    transcript.clear();
    expect(transcript.countByKind('user')).toBe(0);
    expect(transcript.countByKind('assistant')).toBe(0);
  });

  it('keeps turn and pending-steer indexes aligned with updates, moves, and removals', () => {
    const transcript = new TranscriptStore([
      {
        id: 'user-1', turnId: 'turn-1', kind: 'user', status: 'pending',
        userPresentation: 'pending-steer', content: 'first', createdAtMs: 1, updatedAtMs: 1,
      },
      {
        id: 'assistant-1', turnId: 'turn-1', kind: 'assistant', status: 'running',
        content: '', createdAtMs: 2, updatedAtMs: 2,
      },
      {
        id: 'user-2', turnId: 'turn-2', kind: 'user', status: 'pending',
        userPresentation: 'pending-steer', content: 'second', createdAtMs: 3, updatedAtMs: 3,
      },
    ]);

    expect(transcript.cellsForTurn('turn-1').map((cell) => cell.id)).toEqual([
      'user-1', 'assistant-1',
    ]);
    expect(transcript.pendingSteerCells().map((cell) => cell.id)).toEqual(['user-1', 'user-2']);
    expect(transcript.previousCell('assistant-1')?.id).toBe('user-1');

    const revisionBeforeMove = transcript.revision;
    expect(transcript.movePendingSteersToEnd()).toBe(true);
    expect(transcript.revision).toBe(revisionBeforeMove + 1);
    expect(transcript.previousCell('user-1')?.id).toBe('assistant-1');
    expect(transcript.pendingSteerCells().map((cell) => cell.id)).toEqual(['user-1', 'user-2']);

    const revisionAtTail = transcript.revision;
    expect(transcript.movePendingSteersToEnd()).toBe(false);
    expect(transcript.revision).toBe(revisionAtTail);

    transcript.upsert({ id: 'user-1', status: 'succeeded' });
    expect(transcript.pendingSteerCells().map((cell) => cell.id)).toEqual(['user-2']);

    transcript.upsert({ id: 'user-2', turnId: 'turn-1' });
    expect(transcript.cellsForTurn('turn-2')).toEqual([]);
    expect(transcript.cellsForTurn('turn-1').map((cell) => cell.id)).toEqual([
      'assistant-1', 'user-1', 'user-2',
    ]);

    expect(transcript.remove('assistant-1')).toBe(true);
    expect(transcript.cellsForTurn('turn-1').map((cell) => cell.id)).toEqual(['user-1', 'user-2']);
    transcript.clear();
    expect(transcript.cellsForTurn('turn-1')).toEqual([]);
    expect(transcript.pendingSteerCells()).toEqual([]);
  });
  it('keeps unassigned optimistic user-message candidates available for Runtime echoes', () => {
    const transcript = new TranscriptStore([
      {
        id: 'optimistic:user:steer-request',
        kind: 'user',
        status: 'pending',
        userPresentation: 'pending-steer',
        ephemeral: true,
        content: 'focus on the failing test',
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      {
        id: 'history:user:old',
        turnId: 'older-turn',
        kind: 'user',
        status: 'succeeded',
        sourceMessageId: 'message-old',
        content: 'older message',
        createdAtMs: 2,
        updatedAtMs: 2,
      },
      {
        id: 'assistant:current',
        turnId: 'live-turn',
        kind: 'assistant',
        status: 'running',
        content: '',
        createdAtMs: 3,
        updatedAtMs: 3,
      },
    ]);

    expect(
      transcript.userMessageCandidates('live-turn', 'message-steer').map((cell) => cell.id),
    ).toEqual(['optimistic:user:steer-request']);

    transcript.upsert({
      id: 'optimistic:user:steer-request',
      sourceMessageId: 'message-steer',
    });
    expect(
      transcript.userMessageCandidates('live-turn', 'message-steer').map((cell) => cell.id),
    ).toEqual(['optimistic:user:steer-request']);

    transcript.upsert({ id: 'optimistic:user:steer-request', kind: 'assistant' });
    expect(
      transcript.userMessageCandidates('live-turn', 'message-steer').map((cell) => cell.id),
    ).toEqual([]);

    transcript.remove('history:user:old');
    transcript.clear();
    expect(transcript.userMessageCandidates('live-turn', 'message-steer')).toEqual([]);
  });
});
