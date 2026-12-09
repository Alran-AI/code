import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  substituteSkillArguments,
  MAX_SKILL_ARGUMENT_NAMES,
  MAX_SKILL_ARGUMENT_NAME_CHARS,
} from '../src/registry.js';
import type { SkillArguments } from '../src/types.js';

const originalDataDir = process.env.ALRAN_DATA_DIR;
afterEach(() => {
  if (originalDataDir === undefined) delete process.env.ALRAN_DATA_DIR;
  else process.env.ALRAN_DATA_DIR = originalDataDir;
  vi.restoreAllMocks();
});

describe('substituteSkillArguments', () => {
  it('fills positional $1..$9 and preserves missing placeholders literally', () => {
    expect(
      substituteSkillArguments('one=$1 two=$2 nine=$9 missing=$3', {
        arguments: ['alpha', 'beta'],
      }),
    ).toBe('one=alpha two=beta nine=$9 missing=$3');
  });

  it('fills $ARGUMENTS with all positional args joined by a single space', () => {
    expect(substituteSkillArguments('all: $ARGUMENTS.', { arguments: ['a', 'b c', 'd'] })).toBe(
      'all: a b c d.',
    );
    // empty/absent positional -> empty string
    expect(substituteSkillArguments('[$ARGUMENTS]', {})).toBe('[]');
    expect(substituteSkillArguments('[$ARGUMENTS]', { arguments: [] })).toBe('[]');
  });

  it('fills named $name placeholders from namedArguments', () => {
    expect(
      substituteSkillArguments('mode=$mode user=$user-name', {
        namedArguments: { mode: 'fast', 'user-name': 'sam' },
      }),
    ).toBe('mode=fast user=sam');
  });

  it('preserves unknown named placeholders literally', () => {
    expect(substituteSkillArguments('x=$unknown y=$known', { namedArguments: { known: 'K' } })).toBe(
      'x=$unknown y=K',
    );
  });

  it('named takes precedence only for non-positional names; $1 is always positional', () => {
    expect(
      substituteSkillArguments('$1/$mode', {
        arguments: ['pos'],
        namedArguments: { '1': 'named', mode: 'M' },
      }),
    ).toBe('pos/M');
  });

  it('unknown or empty args leave content unchanged', () => {
    expect(substituteSkillArguments('a $1 $foo', {})).toBe('a $1 $foo');
    expect(substituteSkillArguments('a $ARGUMENTS', undefined)).toBe('a $ARGUMENTS');
    expect(substituteSkillArguments('a $1', { arguments: [], namedArguments: {} })).toBe('a $1');
  });

  it('$$ escapes to a literal $ and does not start a placeholder', () => {
    expect(substituteSkillArguments('$$1 $$name $$$1', { arguments: ['A'], namedArguments: { name: 'N' } })).toBe(
      '$1 $name $A',
    );
    expect(substituteSkillArguments('cost $$5', { arguments: ['a', 'b', 'c', 'd', 'e'] })).toBe('cost $5');
  });

  it('substituted values are not rescanned (single pass)', () => {
    expect(
      substituteSkillArguments('$1 $x', { arguments: ['$x'], namedArguments: { x: 'Y' } }),
    ).toBe('$x Y');
  });

  it('fills only the first 64 named arguments (insertion order); 65th stays literal', () => {
    const named: Record<string, string> = {};
    for (let i = 1; i <= 65; i += 1) named[`n${i}`] = `v${i}`;
    const content = Array.from({ length: 65 }, (_, i) => `$n${i + 1}`).join(' ');
    const out = substituteSkillArguments(content, { namedArguments: named });
    const parts = out.split(' ');
    expect(parts[0]).toBe('v1');
    expect(parts[63]).toBe('v64');
    expect(parts[64]).toBe('$n65');
    expect(MAX_SKILL_ARGUMENT_NAMES).toBe(64);
  });

  it('truncates placeholder names longer than 64 chars to 64 for lookup', () => {
    const longName = 'a'.repeat(70);
    const key64 = 'a'.repeat(64);
    expect(
      substituteSkillArguments(`$${longName}`, { namedArguments: { [key64]: 'hit' } }),
    ).toBe('hit');
    // A key longer than 64 chars is never matched via its full name? Lookup uses truncated placeholder name,
    // so providing the long key itself does not match (truncated placeholder != long key).
    expect(
      substituteSkillArguments(`$${longName}`, { namedArguments: { [longName]: 'miss' } }),
    ).toBe(`$${longName}`);
    expect(MAX_SKILL_ARGUMENT_NAME_CHARS).toBe(64);
  });

  it('5000-arg input completes correctly (positional + named caps, no per-arg loop blowup)', () => {
    const args: SkillArguments = {
      arguments: Array.from({ length: 5000 }, (_, i) => `p${i}`),
      namedArguments: Object.fromEntries(
        Array.from({ length: 5000 }, (_, i) => [`k${i}`, `v${i}`]),
      ),
    };
    const out = substituteSkillArguments('$1 $9 $k1 $k64 $k65 $ARGUMENTS', args);
    // Keys are 0-based (k0 first), so the first-64 cap fills k0..k63:
    // $k64 is the 65th entry and stays literal, like $k65.
    expect(out.startsWith('p0 p8 v1 $k64 $k65 p0 p1 p2 ')).toBe(true);
    expect(out.endsWith(' p4999')).toBe(true);
  });

  it('does not treat $0, $- or trailing $ as placeholders', () => {
    expect(substituteSkillArguments('$0 $- end$', { arguments: ['a'] })).toBe('$0 $- end$');
  });

  it('{{DATA_DIR}} still resolves before argument filling (resolve+substitute composition)', async () => {
    process.env.ALRAN_DATA_DIR = '/data\\dir';
    const { resolveSkillContentVariables } = await import('../src/registry.js');
    const content = resolveSkillContentVariables('dir={{DATA_DIR}} arg=$1');
    expect(substituteSkillArguments(content, { arguments: ['X'] })).toBe('dir=/data/dir arg=X');
  });
});
