import { describe, expect, it } from 'vitest';
import {
  encodeSessionHostLine,
  parseSessionHostHeaderLine,
  SESSION_HOST_PROTOCOL_VERSION,
} from '../../../src/daemon/protocol.js';

describe('session host protocol', () => {
  it('encodes a line as single-line JSON', () => {
    expect(encodeSessionHostLine({ op: 'ping' })).toBe('{"op":"ping"}\n');
  });

  it('parses a hello header', () => {
    const header = parseSessionHostHeaderLine(encodeSessionHostLine({ op: 'hello', clientId: 'c1' }));
    expect(header).toEqual({ op: 'hello', clientId: 'c1' });
  });

  it('parses an attach header with create spec', () => {
    const header = parseSessionHostHeaderLine(
      encodeSessionHostLine({
        op: 'attach',
        clientId: 'c2',
        cols: 80.9,
        rows: 24,
        term: 'xterm-256color',
        sessionId: 's1',
        create: { cwd: '/tmp/w', args: ['--session', 'abc'], label: 'my session' },
      }),
    );
    expect(header).toEqual({
      op: 'attach',
      clientId: 'c2',
      cols: 80,
      rows: 24,
      term: 'xterm-256color',
      sessionId: 's1',
      create: { cwd: '/tmp/w', args: ['--session', 'abc'], label: 'my session' },
    });
  });

  it('clamps attach dimensions to a minimum of one', () => {
    const header = parseSessionHostHeaderLine(
      encodeSessionHostLine({ op: 'attach', clientId: 'c3', cols: 0, rows: -4 }),
    );
    expect(header).toMatchObject({ cols: 1, rows: 1 });
  });

  it('rejects attach headers without clientId or dimensions', () => {
    expect(parseSessionHostHeaderLine(encodeSessionHostLine({ op: 'attach', cols: 80, rows: 24 }))).toBeUndefined();
    expect(parseSessionHostHeaderLine(encodeSessionHostLine({ op: 'attach', clientId: 'x' }))).toBeUndefined();
  });

  it('rejects create specs with non-string args', () => {
    const line = encodeSessionHostLine({
      op: 'attach',
      clientId: 'c4',
      cols: 80,
      rows: 24,
      create: { args: ['a', 1] },
    });
    expect(parseSessionHostHeaderLine(line)).toBeUndefined();
  });

  it('rejects unknown ops and garbage', () => {
    expect(parseSessionHostHeaderLine(encodeSessionHostLine({ op: 'nope' }))).toBeUndefined();
    expect(parseSessionHostHeaderLine('not json')).toBeUndefined();
    expect(parseSessionHostHeaderLine('"just a string"')).toBeUndefined();
  });

  it('keeps the protocol version stable at one', () => {
    expect(SESSION_HOST_PROTOCOL_VERSION).toBe(1);
  });
});
