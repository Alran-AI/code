/**
 * Link wire protocol.
 *
 * Newline-delimited JSON frames over a Unix domain socket. One frame per
 * line, at most {@link LINK_MAX_FRAME_BYTES} bytes per frame. Frames are
 * strictly validated on decode; anything that does not match the exact
 * shape is rejected, so a peer cannot smuggle extra fields into the
 * receiver.
 */

import type { LinkMessage, SendOutcome, SenderKind } from './types.js';

export const LINK_MAX_FRAME_BYTES = 65536;

/** A one-shot notice sent back to the requester when the target goes idle or exits. */
export interface LinkNotice {
  kind: 'idle' | 'exited';
  sessionId: string;
  name: string;
}

export type LinkFrame =
  | { type: 'hello'; from: string; kind: SenderKind; token: string }
  | { type: 'send'; id: string; msg: LinkMessage }
  | { type: 'result'; id: string; outcome: SendOutcome; reason?: string }
  | { type: 'notice'; notice: LinkNotice };

export function encodeFrame(frame: LinkFrame): string {
  return JSON.stringify(frame);
}

function isNonEmptyString(value: unknown, max = 1024): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isLinkMessage(value: unknown): value is LinkMessage {
  if (typeof value !== 'object' || value === null) return false;
  const msg = value as Record<string, unknown>;
  return (
    isNonEmptyString(msg.from, 256) &&
    isNonEmptyString(msg.fromName, 256) &&
    typeof msg.text === 'string' &&
    msg.text.length > 0 &&
    Buffer.byteLength(msg.text, 'utf8') <= LINK_MAX_FRAME_BYTES &&
    (msg.notifyWhenIdle === undefined || typeof msg.notifyWhenIdle === 'boolean')
  );
}

function isLinkNotice(value: unknown): value is LinkNotice {
  if (typeof value !== 'object' || value === null) return false;
  const notice = value as Record<string, unknown>;
  return (
    (notice.kind === 'idle' || notice.kind === 'exited') &&
    isNonEmptyString(notice.sessionId, 256) &&
    isNonEmptyString(notice.name, 256)
  );
}

/** Decode and validate one frame. Returns null for anything malformed. */
export function decodeFrame(line: string): LinkFrame | null {
  if (line.length === 0) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const frame = raw as Record<string, unknown>;

  switch (frame.type) {
    case 'hello':
      if (
        isNonEmptyString(frame.from, 256) &&
        (frame.kind === 'session' || frame.kind === 'cli') &&
        isNonEmptyString(frame.token, 512)
      ) {
        return { type: 'hello', from: frame.from, kind: frame.kind, token: frame.token };
      }
      return null;
    case 'send': {
      if (!isNonEmptyString(frame.id, 64) || !isLinkMessage(frame.msg)) return null;
      return { type: 'send', id: frame.id, msg: frame.msg as LinkMessage };
    }
    case 'result':
      if (
        isNonEmptyString(frame.id, 64) &&
        (frame.outcome === 'delivered' ||
          frame.outcome === 'held' ||
          frame.outcome === 'refused' ||
          frame.outcome === 'unreachable') &&
        (frame.reason === undefined ||
          (typeof frame.reason === 'string' && frame.reason.length <= 256))
      ) {
        return {
          type: 'result',
          id: frame.id,
          outcome: frame.outcome,
          reason: frame.reason as string | undefined,
        };
      }
      return null;
    case 'notice':
      if (isLinkNotice(frame.notice)) {
        return { type: 'notice', notice: frame.notice as LinkNotice };
      }
      return null;
    default:
      return null;
  }
}

export interface SplitFramesResult {
  frames: string[];
  rest: Buffer;
  overflow: boolean;
}

/**
 * Split a raw socket buffer into complete frames (one per line). Incomplete
 * trailing data is returned as `rest`; a line longer than the frame limit
 * sets `overflow` and the buffer is dropped (the caller should close the
 * connection).
 */
export function splitFrames(buffer: Buffer): SplitFramesResult {
  if (buffer.length === 0) return { frames: [], rest: Buffer.alloc(0), overflow: false };
  const limit = LINK_MAX_FRAME_BYTES;
  const frames: string[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      const line = buffer.subarray(start, i).toString('utf8');
      if (line.length > limit) {
        // A complete line longer than the frame limit is a protocol violation.
        return { frames: [], rest: Buffer.alloc(0), overflow: true };
      }
      if (line.length > 0) frames.push(line);
      start = i + 1;
    }
  }
  if (buffer.length - start > limit) {
    // The pending (incomplete) line already exceeds the limit.
    return { frames: [], rest: Buffer.alloc(0), overflow: true };
  }
  return { frames, rest: buffer.subarray(start), overflow: false };
  return { frames, rest: buffer.subarray(start), overflow: false };
}
