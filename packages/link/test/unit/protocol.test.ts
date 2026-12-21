import { describe, expect, it } from 'vitest';

import {
  decodeFrame,
  encodeFrame,
  splitFrames,
  LINK_MAX_FRAME_BYTES,
} from '../../src/protocol.js';

describe('frame round-trip', () => {
  it('hello', () => {
    const frame = { type: 'hello' as const, from: 'cli-123', kind: 'cli' as const, token: 't' };
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });
  it('send with notify flag', () => {
    const frame = {
      type: 'send' as const,
      id: 'abc',
      msg: { from: 's1', fromName: 'alpha', text: 'hello', notifyWhenIdle: true },
    };
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });
  it('result with reason', () => {
    const frame = { type: 'result' as const, id: 'abc', outcome: 'held' as const, reason: 'r' };
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });
  it('notice', () => {
    const frame = {
      type: 'notice' as const,
      notice: { kind: 'idle' as const, sessionId: 's1', name: 'alpha' },
    };
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });
});

describe('decodeFrame rejects malformed input', () => {
  it('non-json', () => {
    expect(decodeFrame('not json')).toBeNull();
  });
  it('unknown type', () => {
    expect(decodeFrame('{"type":"explode"}')).toBeNull();
  });
  it('hello with missing token', () => {
    expect(decodeFrame('{"type":"hello","from":"a","kind":"cli"}')).toBeNull();
  });
  it('hello with wrong kind', () => {
    expect(decodeFrame('{"type":"hello","from":"a","kind":"root","token":"t"}')).toBeNull();
  });
  it('send with empty text', () => {
    expect(
      decodeFrame('{"type":"send","id":"1","msg":{"from":"a","fromName":"b","text":""}}'),
    ).toBeNull();
  });
  it('send with non-string text', () => {
    expect(
      decodeFrame('{"type":"send","id":"1","msg":{"from":"a","fromName":"b","text":7}}'),
    ).toBeNull();
  });
  it('result with unknown outcome', () => {
    expect(decodeFrame('{"type":"result","id":"1","outcome":"sent"}')).toBeNull();
  });
  it('extra fields are tolerated but not smuggled: decode returns the exact shape', () => {
    const frame = decodeFrame(
      '{"type":"hello","from":"a","kind":"cli","token":"t","evil":true}',
    );
    expect(frame).toEqual({ type: 'hello', from: 'a', kind: 'cli', token: 't' });
  });
});

describe('splitFrames', () => {
  it('splits complete lines and keeps the partial tail', () => {
    const buffer = Buffer.from('{"a":1}\n{"a":', 'utf8');
    const { frames, rest } = splitFrames(buffer);
    expect(frames).toEqual(['{"a":1}']);
    expect(rest.toString('utf8')).toBe('{"a":');
  });

  it('flags overflow when a line exceeds the frame limit', () => {
    const line = Buffer.alloc(LINK_MAX_FRAME_BYTES + 10, 0x61);
    const { overflow } = splitFrames(Buffer.concat([line, Buffer.from('\n', 'utf8')]));
    expect(overflow).toBe(true);
  });

  it('handles multiple frames in one chunk', () => {
    const buffer = Buffer.from('l1\nl2\nl3\n', 'utf8');
    const { frames, rest } = splitFrames(buffer);
    expect(frames).toEqual(['l1', 'l2', 'l3']);
    expect(rest.length).toBe(0);
  });
});
