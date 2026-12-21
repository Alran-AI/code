import { stripVTControlCharacters } from 'node:util';

/** A bounded, single-line label suitable for an OSC payload. */
export function sanitizeTerminalLabel(value: string, maxLength = 240): string {
  return Array.from(
    sanitizeTerminalText(value)
      .replace(/[\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, '')
      .replace(/\s+/gu, ' ')
      .trim(),
  )
    .slice(0, maxLength)
    .join('');
}

/**
 * Zero-width / invisible characters ignored when matching a Session name for
 * resume/list lookup: soft hyphen, Arabic letter mark, zero-width space,
 * ZWNJ, ZWJ, LRM/RLM, bidi embeddings/overrides, word joiner and related
 * invisible operators, bidi isolates, and BOM. This extends the
 * `sanitizeTerminalLabel` strip set with U+200C/U+200D (ZWNJ/ZWJ), which
 * occur inside Persian/Hindi words and emoji ZWJ sequences.
 */
const SESSION_NAME_INVISIBLE = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu;

/**
 * Normalize a Session name/title for MATCHING ONLY: NFC-compose, then strip
 * zero-width/invisible characters. Case is preserved, so exact-name
 * comparisons stay case-sensitive exactly as before. Callers must apply this
 * to both the stored name and the lookup string; stored/displayed names are
 * never mutated.
 */
export function normalizeSessionNameForMatch(name: string): string {
  return name.normalize('NFC').replace(SESSION_NAME_INVISIBLE, '');
}

/** Zero-width-insensitive, NFC-aware equality for Session names/titles. */
export function sessionNamesEqualForMatch(left: string, right: string): boolean {
  return normalizeSessionNameForMatch(left) === normalizeSessionNameForMatch(right);
}

interface SessionNameMatchCandidate {
  readonly title?: string;
  /** Epoch-ms number or ISO string, matching TuiSession.updatedAt. */
  readonly updatedAt?: number | string;
  readonly sessionId: string;
}

function sessionUpdatedMs(value: number | string | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') return Date.parse(value) || 0;
  return 0;
}

/**
 * Find a Session by exact name/title under {@link sessionNamesEqualForMatch}.
 * Deterministic under ambiguity: when several names differ only by zero-width
 * characters, the most recently updated wins; equal timestamps break by
 * ascending sessionId. Returns undefined when nothing matches.
 */
export function findSessionByNameForMatch<T extends SessionNameMatchCandidate>(
  sessions: readonly T[],
  reference: string,
): T | undefined {
  const wanted = normalizeSessionNameForMatch(reference);
  if (!wanted) return undefined;
  let best: T | undefined;
  let bestUpdatedMs = -Infinity;
  for (const session of sessions) {
    if (!session.title || normalizeSessionNameForMatch(session.title) !== wanted) continue;
    const updatedMs = sessionUpdatedMs(session.updatedAt);
    if (
      !best ||
      updatedMs > bestUpdatedMs ||
      (updatedMs === bestUpdatedMs && session.sessionId < best.sessionId)
    ) {
      best = session;
      bestUpdatedMs = updatedMs;
    }
  }
  return best;
}

export function sanitizeTerminalText(value: string): string {
  // Consume terminal strings, including incomplete streaming prefixes and C1
  // forms, before stripping ordinary ANSI styles. Their payload is not prose.
  const text = value.replace(
    /(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)|(?:\u001b[P^_X]|[\u0090\u0098\u009e\u009f])[\s\S]*?(?:\u001b\\|\u009c|$)/gu,
    '',
  );
  return stripVTControlCharacters(text)
    .replace(/\r\n/gu, '\n')
    .replace(/\r/gu, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '');
}
