import { describe, expect, it } from 'vitest';
import {
  lastObject,
  excerpt,
  failure,
  guardChange,
  nextMove,
  parseHandoff,
  parseReview,
  parseVerdicts,
  type Change,
  type Move,
} from '../../src/policy/index.js';

const change = (more: Partial<Change>): Change => ({ files: [], existing: [], diff: '', links: [], manifests: [], ...more });
const added = (file: string, ...lines: string[]): string =>
  `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${String(lines.length)} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
const RULES = { scope: ['src/**', 'test/**'], forbidden: [] };

describe('the rules for a change', () => {
  it('grants a test only by its exact path or by permission, and tells the reviewer', () => {
    const edit = change({ files: ['test/a.test.ts'], existing: ['test/a.test.ts'] });
    expect(guardChange(edit, RULES).violations).toHaveLength(1);
    for (const rules of [{ ...RULES, scope: ['test/a.test.ts'] }, { ...RULES, mayChangeTests: true }]) {
      expect(guardChange(edit, rules)).toMatchObject({ violations: [], hints: [expect.stringMatching(/with permission/u)] });
    }
  });

  it('allows dependencies and new scripts, but not new meanings or hooks of old scripts', () => {
    const scripts = (before: object, after: object) =>
      guardChange(change({
        files: ['package.json'],
        existing: ['package.json'],
        manifests: [{ path: 'package.json', before: JSON.stringify({ scripts: before }), after: JSON.stringify({ scripts: after }) }],
      }), { scope: ['package.json'], forbidden: [] }).violations.length;
    expect(scripts({ test: 'a' }, { test: 'a', lint: 'b' })).toBe(0);
    expect(scripts({ test: 'a' }, { test: 'b' })).toBe(1);
    expect(scripts({ test: 'a' }, {})).toBe(1);
    expect(scripts({ test: 'a' }, { test: 'a', pretest: 'rm -r test' })).toBe(1);
  });

  it('points a reviewer at code that only looks finished, and does not judge it', () => {
    const lines = ['if (process.env.NODE_ENV === "test") return 1;', 'try { a(); } catch {}', '// TODO later', 'const x = 1;'];
    const { violations, hints } = guardChange(change({ files: ['src/a.ts'], diff: added('src/a.ts', ...lines) }), RULES);
    expect(violations).toEqual([]);
    expect(hints.map((hint) => hint.split(': ')[1])).toEqual(['behaves differently under test', 'swallows an error', 'unfinished code']);
  });

  it('tells links inside the workspace from links out of it', () => {
    const link = (path: string, target: string) => guardChange(change({ files: [path], links: [{ path, target }] }), RULES).violations.length;
    expect([link('src/a', 'b'), link('src/x/a', '../../test/b')]).toEqual([0, 0]);
    expect([link('src/a', '../../b'), link('src/a', '/etc'), link('src/a', 'x/../../../b')]).toEqual([1, 1, 1]);
  });
});

describe('answers of models', () => {
  it('finds the last fitting object between prose, fences and broken commas', () => {
    const text = 'I used {braces} and {"done": ["old"]}.\n```json\n{"done": "one thing", "concerns": ["a } in text", "none"],}\n```\nBye {';
    expect(parseHandoff(text)).toMatchObject({ done: ['one thing'], concerns: ['a } in text'] });
    expect(parseHandoff('all good!').missing).toBe(true);
  });

  it('puts in a bracket that was forgotten, but does not finish a text that was cut off', () => {
    expect(lastObject('{"findings": [{"title": "a", "proof": {"script": "x"}]}', ['findings'])).toEqual({ findings: [{ title: 'a', proof: { script: 'x' } }] });
    expect(lastObject('{"findings": [{"title": "a"', ['findings'])).toBeUndefined();
  });

  it('accepts an approval only with evidence for every criterion', () => {
    const criteria = [{ id: 'C1', text: '' }, { id: 'C2', text: '' }];
    const review = (value: object) => parseReview(JSON.stringify(value), criteria);
    const seen = (criterion: string, evidence = 'ran it and saw the right output') => ({ criterion, evidence });
    expect(review({ checked: [seen('C1'), seen('C2')], findings: [] })).toBeDefined();
    expect(review({ checked: [seen('C1')], findings: [] })).toBeUndefined();
    expect(review({ checked: [seen('C1'), seen('C2', 'ok')], findings: [] })).toBeUndefined();
    expect(review({ findings: [{ title: 'broken', proof: { file: 'a', quote: 'return 1' } }] })?.findings[0]).toMatchObject({
      blocking: true,
      proof: { file: 'a', quote: 'return 1' },
    });
  });

  it('drops a finding only for a stated reason', () => {
    const verdicts = parseVerdicts('{"verdicts": [{"finding": 1, "verdict": "wrong"}, {"finding": "2", "verdict": "wrong", "reason": "not asked for"}]}');
    expect(verdicts.map(({ real }) => real)).toEqual([true, false]);
  });
});

describe('the ladder', () => {
  const climb = (...texts: string[]): string[] => {
    const tried: { move: Move; failure: ReturnType<typeof failure> }[] = [];
    let move: Move | 'stuck' = 'first';
    const moves: string[] = [];
    for (const text of texts) {
      if (move === 'stuck') break;
      tried.push({ move, failure: failure('check', text) });
      move = nextMove(tried);
      moves.push(move);
    }
    return moves;
  };

  it('repairs while the failure changes, and starts over when it does not', () => {
    expect(climb('type error', 'wrong total', 'crash')).toEqual(['repair', 'repair', 'fresh']);
    expect(climb('wrong total', 'wrong total')).toEqual(['repair', 'fresh']);
  });

  it('notices a circle and a failure that differs only in numbers', () => {
    expect(climb('a is red', 'b is red', 'a is red')).toEqual(['repair', 'repair', 'fresh']);
    expect(climb('took 12 ms at /tmp/x1/a.ts:4', 'took 99 ms at /tmp/y2/a.ts:7')).toEqual(['repair', 'fresh']);
  });

  it('keeps the work when only a reviewer objects', () => {
    const tried: { move: Move; failure: ReturnType<typeof failure> }[] = [{ move: 'first', failure: failure('review', 'no test') }];
    tried.push({ move: 'repair', failure: failure('review', 'no test') });
    expect(nextMove(tried)).toBe('repair');
  });

  it('ends', () => {
    expect(climb('a', 'a', 'a', 'a', 'a')).toEqual(['repair', 'fresh', 'switch', 'stuck']);
    expect(climb(...'abcdefghijk').at(-1)).toBe('stuck');
    expect(climb(...'abcdefghijk')).toHaveLength(9);
  });
});

it('keeps the telling lines of a long output', () => {
  const noise = Array.from({ length: 5_000 }, (_, index) => `ok ${String(index)}`);
  const text = excerpt([...noise.slice(0, 2_500), '\u001B[31mAssertionError: expected 1 to be 2\u001B[0m', ...noise.slice(2_500), '1 test broken'].join('\n'));
  expect(text).toMatch(/AssertionError: expected 1 to be 2[\s\S]*1 test broken/u);
  expect(text.split('\n').length).toBeLessThan(20);
});
