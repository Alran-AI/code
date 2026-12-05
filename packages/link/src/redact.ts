/**
 * Redaction for the local Link message log.
 *
 * The log is local and private, but it must not become a secret store:
 * anything that looks like a credential in a message is replaced with
 * `[redacted]` before it is written.
 */

// The value is a quoted string, or a token that may continue for one more
// whitespace-separated word (covers "Authorization: Bearer <jwt>").
const KEY_VALUE = new RegExp(
  String.raw`\b(api[_-]?key|apikey|secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|authorization|bearer|private[_-]?key|client[_-]?secret)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;)]{2,}(?:\s+[^\s,;)]+){0,1})`,
  'gi',
);

const OPAQUE_PREFIXES =
  /\b(sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,}|sk_test_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;

/** Base64-ish blobs long enough and mixed enough to be a credential. */
const LONG_BASE64 = /\b[A-Za-z0-9+/]{48,}={0,2}\b/g;

const REDACTED = '[redacted]';

function isMixedCaseOrDigitRun(value: string): boolean {
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  for (const ch of value) {
    if (ch >= 'A' && ch <= 'Z') hasUpper = true;
    else if (ch >= 'a' && ch <= 'z') hasLower = true;
    else if (ch >= '0' && ch <= '9') hasDigit = true;
  }
  const classes = [hasUpper, hasLower, hasDigit].filter(Boolean).length;
  return classes >= 2;
}

export function redactSecrets(text: string): string {
  if (text === '') return text;
  let out = text.replace(KEY_VALUE, (_m, key: string, sep: string) => `${key}${sep}${REDACTED}`);
  out = out.replace(OPAQUE_PREFIXES, REDACTED);
  out = out.replace(LONG_HEX, REDACTED);
  out = out.replace(LONG_BASE64, (m) => (isMixedCaseOrDigitRun(m) ? REDACTED : m));
  return out;
}
