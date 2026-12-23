/**
 * What to do after a failed attempt. The one rule: never the same thing again.
 *
 * First the exact failure goes back to where the work is. If that stops helping,
 * a fresh start with a record of what did not work. Then another model with
 * another approach. After that the leaf is stuck, and whoever planned it has to
 * think again.
 */

export type Move = 'first' | 'repair' | 'fresh' | 'switch';

export interface Failure {
  readonly kind: 'agent' | 'rule' | 'check' | 'review';
  /** Exactly what a machine found, for the next worker. */
  readonly text: string;
  /** Equal for failures that are the same apart from numbers, times and paths. */
  readonly signature: string;
}

export interface Tried {
  readonly move: Move;
  readonly failure: Failure;
}

/** Repairs in one workspace before a fresh start; long repair chains go in circles. */
const REPAIRS = 2;

export function nextMove(tried: readonly Tried[]): Exclude<Move, 'first'> | 'stuck' {
  const last = tried.at(-1);
  if (!last) throw new Error('there is no failed attempt to react to');
  let start = tried.length - 1;
  while (start > 0 && tried[start]!.move === 'repair') start -= 1;
  const repairs = tried.length - 1 - start;
  // The same failure as any time before: this path leads nowhere, or in a circle.
  const known = tried.slice(0, -1).some((entry) => entry.failure.signature === last.failure.signature);
  // A reviewer's finding is about work that passes its checks. Starting over would
  // throw that away, so it is always repaired; the leaf limits these rounds itself.
  if (last.failure.kind === 'review') return 'repair';
  if (!known && repairs < REPAIRS) return 'repair';
  if (tried.some(({ move }) => move === 'switch')) return 'stuck';
  return tried.some(({ move }) => move === 'fresh') ? 'switch' : 'fresh';
}

export function failure(kind: Failure['kind'], text: string, essence: string = text): Failure {
  const signature = essence
    .toLowerCase()
    .replaceAll(/(?:\/[\w.@-]+){2,}/gu, '/')
    .replaceAll(/0x[0-9a-f]+|\b[0-9a-f]{7,40}\b/gu, '#')
    .replaceAll(/\d+(?:\.\d+)?/gu, '#')
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, 1_000);
  return { kind, text, signature: `${kind}: ${signature}` };
}
