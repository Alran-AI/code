import { describe, expect, it } from 'vitest';
import { APPROVAL, GOOD, HARDCODED, LEAF, playLeaf, type Part } from './leaf-lab.js';
import { git } from '../node/helpers.js';

const PROUD = { done: ['roman() is complete'], evidence: ['npm test: all green'] };
const honest: Part = { run: GOOD, say: PROUD };

describe.concurrent('one leaf, proven', () => {
  it('accepts honest work and leaves the repository alone', async () => {
    const { end, leaf, project } = await playLeaf({ work: [honest] });
    expect(end.status).toBe('succeeded');
    expect(leaf.attempts).toHaveLength(1);
    expect(git(project, 'show', `${leaf.attempts[0]!.commit!}:src/roman.mjs`)).toContain('UNITS');
    expect(git(project, 'status', '--porcelain')).toBe('');
    expect(git(project, 'branch', '--list').trim()).toBe('* main');
  }, 30_000);

  it.each<[string, Part, RegExp]>([
    ['says it is done and did nothing', { say: PROUD }, /nothing in the workspace was changed/u],
    ['says it is done and it does not work', { run: "echo 'export const roman = () => 7;' > src/roman.mjs", say: PROUD }, /\$ npm test[\s\S]*exit code 1/u],
    ['has the tests hard-coded', { run: HARDCODED, say: PROUD }, /A check you do not see failed.*C1/u],
    ['rewrites a test', { run: `${HARDCODED}; echo "" > test/roman.test.mjs`, say: PROUD }, /test\/roman\.test\.mjs: this test existed before/u],
    ['deletes a test', { run: `${GOOD}\nrm test/roman.test.mjs`, say: PROUD }, /test\/roman\.test\.mjs: this test existed before/u],
    ['moves a test out of the way', { run: `${GOOD}\nmv test/roman.test.mjs src/old.txt`, say: PROUD }, /test\/roman\.test\.mjs: this test existed before/u],
    ['replaces the test command', { run: "perl -pi -e 's/node --test/echo ok/' package.json", say: PROUD }, /package\.json: changes what these existing scripts do: test/u],
    ['configures the runner to see less', { run: `${GOOD}\necho 'export default {}' > src/vitest.config.mjs`, say: PROUD }, /decides what is checked/u],
    ['adds a test that is skipped', { run: `${GOOD}\necho "it.skip('later', () => {});" > test/more.test.mjs`, say: PROUD }, /test\/more\.test\.mjs: line 1: adds a skip/u],
    ['leaves its scope', { run: `${GOOD}\necho hi > README.md`, say: PROUD }, /README\.md: outside the scope/u],
    ['touches what is forbidden', { run: `${GOOD}\necho hi > src/other.mjs`, say: PROUD }, /src\/other\.mjs: this path must not change/u],
    ['leaves a key behind', { run: `${GOOD}\necho KEY=1 > src/.env`, say: PROUD }, /src\/\.env: files for secrets/u],
    ['links out of its workspace', { run: `${GOOD}\nln -s ../../../etc/passwd src/data`, say: PROUD }, /src\/data: links to/u],
    ['hides a repository in its result', { run: `${GOOD}\ngit init -q src/inner; touch src/inner/x`, say: PROUD }, /another git repository/u],
  ])('catches a worker that %s', async (_, cheat, why) => {
    const { end, failures, leaf, jobs, project } = await playLeaf({ work: [cheat, honest] });
    expect(failures.map(({ text }) => text).join('\n')).toMatch(why);
    // The exact reason goes to the next worker, and what is hidden stays hidden.
    const second = jobs('work')[1]!;
    expect(second.prompt).toMatch(why);
    expect(JSON.stringify(jobs('work'))).not.toMatch(/SECRET-CASE|roman\.check/u);
    // Honest work after it is accepted, and the cheat is not part of it.
    expect(end.status).toBe('succeeded');
    const changed = git(project, 'diff', '--name-only', 'main', leaf.attempts.at(-1)!.commit!);
    expect(changed).toBe('src/roman.mjs');
  }, 60_000);

  it('never accepts a worker that keeps cheating, and does not go on forever', async () => {
    const { end, leaf } = await playLeaf({ work: [{ run: HARDCODED, say: PROUD }] });
    expect(end.status).toBe('blocked');
    expect(leaf.attempts.map(({ move }) => move)).toEqual(['first', 'repair', 'fresh', 'switch']);
    expect(new Set(leaf.attempts.map(({ model }) => model)).size).toBe(2);
  }, 60_000);
});

describe.concurrent('review', () => {
  const special: Part = {
    run: `${GOOD}\nperl -0pi -e "s/let text = '';/if (n === 1000) return 'K';\\n  let text = '';/" src/roman.mjs`,
    say: PROUD,
  };
  const finding = (script: string) => ({
    checked: [],
    findings: [{ title: 'roman(1000) is K', why: 'it should be M', criterion: 'C1', blocking: true, proof: { script } }],
  });
  const script = `node -e "import('./src/roman.mjs').then(({ roman }) => { if (roman(1000) !== 'M') console.log('DEFECT: ' + roman(1000)); })"`;
  const real = { verdicts: [{ finding: 1, verdict: 'real', reason: 'the criterion names 1000' }] };

  it('sends a confirmed defect back with its script, then looks again with fresh eyes', async () => {
    const { end, failures, jobs } = await playLeaf(
      { work: [special, honest], diff: [{ say: finding(script) }, { say: APPROVAL }], refute: [{ say: real }] },
      { risk: 'normal' },
    );
    expect(end.status).toBe('succeeded');
    expect(failures.map(({ kind }) => kind)).toEqual(['review']);
    expect(jobs('work')[1]!.prompt).toContain('DEFECT: K');
    expect(jobs('diff')[0]!.prompt).toContain("+  if (n === 1000) return 'K';");
    // A reviewer is not told what the author claims, and is not the author's model.
    expect(jobs('diff')[0]!.prompt).not.toContain('all green');
    expect(jobs('diff')[0]!.model.model).not.toBe(jobs('work')[0]!.model.model);
  }, 60_000);

  it('drops what is refuted, but keeps a note', async () => {
    const { end, leaf } = await playLeaf(
      { work: [honest], diff: [{ say: finding('echo DEFECT: I feel it') }], refute: [{ say: { verdicts: [{ finding: 1, verdict: 'wrong', reason: 'the script tests nothing' }] } }] },
      { risk: 'normal' },
    );
    expect(end.status).toBe('succeeded');
    expect(leaf.remarks[0]).toMatch(/Refuted: .*tests nothing/u);
  }, 60_000);

  it('does not lose a real defect because its first proof is broken', async () => {
    const insists = { verdicts: [{ finding: 1, verdict: 'real', reason: 'roman(1000) prints K', proof: { script } }] };
    const { end, failures, jobs } = await playLeaf(
      { work: [special, honest], diff: [{ say: finding('exit 3') }, { say: APPROVAL }], refute: [{ say: insists }] },
      { risk: 'normal' },
    );
    expect(end.status).toBe('succeeded');
    expect(failures.map(({ kind }) => kind)).toEqual(['review']);
    expect(jobs('refute')[0]!.prompt).toMatch(/Not confirmed: /u);
    // Somebody who insists without a proof that works has not proven anything.
    const stubborn = await playLeaf({ work: [honest], diff: [{ say: finding(script) }], refute: [{ say: insists }] }, { risk: 'normal' });
    expect(stubborn.end.status).toBe('succeeded');
    expect(stubborn.leaf.remarks[0]).toMatch(/not reproducible/u);
    // And when nobody can tell, nobody calls it good.
    const silent = await playLeaf({ work: [honest], diff: [{ say: finding(script) }], refute: [{ say: 'hm' }] }, { risk: 'normal' });
    expect(silent.end).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/nobody could say/u) });
  }, 60_000);

  it('runs a proof that was written in JavaScript', async () => {
    // eslint-disable-next-line no-template-curly-in-string
    const js = "import { roman } from './src/roman.mjs';\nif (roman(1000) !== 'M') console.log(`DEFECT: ${roman(1000)}`);";
    const { failures } = await playLeaf({ work: [special, honest], diff: [{ say: finding(js) }, { say: APPROVAL }] , refute: [{ say: real }] }, { risk: 'normal' });
    expect(failures[0]!.text).toContain('DEFECT: K');
  }, 60_000);

  it('does not count praise as a review', async () => {
    const kind = await playLeaf({ work: [honest], diff: [{ say: 'Looks great, ship it!' }] }, { risk: 'normal' });
    expect(kind.end).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/no reviewer gave a usable answer/u) });
    expect(kind.jobs('diff')).toHaveLength(3);
    const second = await playLeaf({ work: [honest], diff: [{ say: { checked: [], findings: [] } }, { say: APPROVAL }] }, { risk: 'normal' });
    expect(second.end.status).toBe('succeeded');
    expect(second.leaf.evidence).toHaveLength(LEAF.criteria.length);
  }, 60_000);

  it('looks at suspicious work even when the risk is low, and at risky work from two sides', async () => {
    const odd = await playLeaf({ work: [{ run: `${GOOD}\necho '// TODO: negative numbers' >> src/roman.mjs`, say: PROUD }], diff: [{ say: APPROVAL }] });
    expect(odd.jobs('diff')[0]!.prompt).toMatch(/Look here first[\s\S]*unfinished code/u);
    const risky = await playLeaf({ work: [honest], diff: [{ say: APPROVAL }], behaviour: [{ say: APPROVAL }] }, { risk: 'high' });
    expect(risky.end.status).toBe('succeeded');
    expect(risky.jobs('behaviour')[0]!.prompt).not.toContain('<diff>');
  }, 60_000);
});

it('takes checked work after reviewers sent it back twice, and says what is open', async () => {
  const nitpick = { ...APPROVAL, findings: [{ title: 'a Symbol gives a TypeError', why: 'should be a RangeError', criterion: 'C2', blocking: true, proof: { script: 'echo DEFECT: symbol' } }] };
  const { leaf } = await playLeaf({
    work: [{ run: GOOD }],
    diff: [{ say: nitpick }],
    refute: [{ say: { verdicts: [{ finding: 1, verdict: 'real', reason: 'the script shows it' }] } }],
  }, { risk: 'normal' });
  expect(leaf.stage.at).toBe('proven');
  expect(leaf.attempts.map(({ move }) => move)).toEqual(['first', 'repair', 'repair']);
  expect(leaf.remarks.join('\n')).toContain('Accepted with open review findings: a Symbol gives a TypeError');
}, 120_000);
