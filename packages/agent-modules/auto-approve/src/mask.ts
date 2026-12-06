/**
 * Secret masking for decision records, reviewer state, and summaries
 * (Design §14.1: "Geheimnisse werden maskiert").
 *
 * Deliberately conservative: the goal is to keep a decision log and a model
 * prompt exfiltration-proof, not to be a full secret scanner. Patterns cover
 * the shapes agents actually meet: bearer tokens, API-key env values, AWS
 * material, private key blocks, and `.env`-style KEY=value lines.
 */

const BEARER_RE = /\b[bB]earer\s+[A-Za-z0-9\-_+=.\x2F]{8,}/g;
const TOKEN_KV_RE =
  /(?<=\b[A-Z][A-Z0-9_]{2,}=(?!"?))("[^"]{8,}"|'[^']{8,}'|[^\s]{8,})/g;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const AWS_SECRET_RE = /(?<=aws_secret_access_key\s*[:=]\s*)[A-Za-z0-9/+]{40}/g;
const OPENAI_KEY_RE = /\bsk-[A-Za-z0-9\-_]{20,}\b/g;
const GITHUB_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{10,}\b/g;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY( BLOCK)?-----/g;
const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi;
const HEX64_RE = /\b[0-9a-f]{64}\b/g;

export interface MaskResult {
  masked: string;
  /** Number of secrets masked. */
  count: number;
  /** True when the input already contained a masked placeholder. */
  alreadyMasked: boolean;
}

export const MASK_PLACEHOLDER = '[REDACTED]';

/**
 * Mask secret-looking values in a single string. Returns the masked string.
 * Idempotent: a second pass over already-masked output changes nothing.
 */
export function maskSecrets(input: string): MaskResult {
  if (typeof input !== 'string' || input.length === 0) {
    return { masked: input ?? '', count: 0, alreadyMasked: false };
  }
  const alreadyMasked = input.includes(MASK_PLACEHOLDER);
  let out = input;
  let count = 0;
  out = out.replace(PRIVATE_KEY_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(PEM_CERT_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(URL_CRED_RE, (_m, p1: string) => {
    count += 1;
    return `${p1}${MASK_PLACEHOLDER}@`;
  });
  out = out.replace(BEARER_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(OPENAI_KEY_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(GITHUB_TOKEN_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(SLACK_TOKEN_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(AWS_KEY_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(AWS_SECRET_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(JWT_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  out = out.replace(HEX64_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  // KEY=value secrets: keep the key, mask the value.
  out = out.replace(TOKEN_KV_RE, () => {
    count += 1;
    return MASK_PLACEHOLDER;
  });
  return { masked: out, count, alreadyMasked };
}

/** Recursively mask strings in a JSON-like structure (tool inputs, records). */
export function maskDeep<T>(value: T): T {
  if (typeof value === 'string') {
    const { masked } = maskSecrets(value);
    return masked as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => maskDeep(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = maskDeep(v);
    }
    return out as T;
  }
  return value;
}
