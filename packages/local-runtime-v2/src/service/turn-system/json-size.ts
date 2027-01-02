import { Buffer } from 'node:buffer';

/**
 * Bytes of `value` as JSON when they are more than `limit`, otherwise undefined.
 *
 * Requests are measured before every step, and they contain the whole conversation. Building the JSON
 * only to count it costs more with every step, and nearly all requests are far below their limit. An
 * upper bound shows that without building anything; only what comes close is measured exactly.
 */
export function jsonBytesOver(value: unknown, limit: number): number | undefined {
  if (boundJsonBytes(value, limit) <= limit) return undefined;
  const bytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  return bytes > limit ? bytes : undefined;
}

/** A UTF-16 unit takes at most six bytes: `\u001f`. */
const MAX_BYTES_PER_UNIT = 6;
const MAX_NUMBER_BYTES = 25;
/** Deeper values are left to the exact way, cyclic ones among them. */
const MAX_DEPTH = 64;

/** Never less than the real size. Infinity when there is no telling, or as soon as it is over the limit. */
function boundJsonBytes(value: unknown, limit: number, depth = 0): number {
  switch (typeof value) {
    case 'string':
      return 2 + value.length * MAX_BYTES_PER_UNIT;
    case 'number':
      return MAX_NUMBER_BYTES;
    case 'object':
      break;
    default:
      // `false`, or `null` for what JSON does not know. JSON.stringify refuses a bigint by itself.
      return typeof value === 'bigint' ? Number.POSITIVE_INFINITY : 5;
  }
  if (value === null) return 4;
  if (depth >= MAX_DEPTH || ArrayBuffer.isView(value) || 'toJSON' in value) return Number.POSITIVE_INFINITY;
  let bytes = 2;
  if (Array.isArray(value)) {
    for (const item of value) {
      bytes += 1 + boundJsonBytes(item, limit, depth + 1);
      if (bytes > limit) return Number.POSITIVE_INFINITY;
    }
    return bytes;
  }
  for (const key of Object.keys(value)) {
    bytes += 4 + key.length * MAX_BYTES_PER_UNIT + boundJsonBytes(Reflect.get(value, key), limit, depth + 1);
    if (bytes > limit) return Number.POSITIVE_INFINITY;
  }
  return bytes;
}
