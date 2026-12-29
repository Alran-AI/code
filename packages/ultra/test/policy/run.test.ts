import { describe, expect, it } from 'vitest';
import { leavesOf, standing } from '../../src/policy/index.js';
import { git } from '../node/helpers.js';
import { GOOD, type Part, type Play } from './leaf-lab.js';
import { approve, check, CLI, COMMAND, COMMAND_CHECK, contractOf, DONE, ERRORS, ERRORS_CHECK, JUDGE, play, VALUES, VALUES_CHECK, write } from './run-lab.js';

describe.concurrent('a whole run', () => {
  it('goes from a sentence to a branch, and touches nothing else', async () => {
    const { end, run, project, branch, jobs } = await play({});
    expect(end).toEqual({ status: 'succeeded', reason: 'all 3 criteria hold' });
    expect(branch).toBe('ultra/r1');
    expect(git(project, 'show', '--stat', '--format=', 'ultra/r1')).not.toMatch(/judge/u);
    expect(git(project, 'status', '--porcelain')).toBe('');
    expect(git(project, 'diff', '--name-only', 'main', 'ultra/r1').split('\n')).toEqual(['cli.mjs', 'src/roman.mjs']);
    expect(standing(run).map(({ state }) => state)).toEqual(['checked', 'checked', 'checked']);
    // What was red before is written down and not held against the run.
    expect(run.before).toMatchObject({ red: ['lint'] });
    expect(JSON.stringify(jobs('work'))).not.toMatch(/1994|hidden\/values/u);
  }, 120_000);

  it('does not succeed when all tests are green and a feature is missing', async () => {
    // The judge forgot the command, every check is green, and the builder is proud.
    const forgetful: Part = { run: VALUES_CHECK + ERRORS_CHECK, say: { checks: [check('values', 'C1'), check('errors', 'C2')] } };
    const missing = {
      checked: approve(2).say,
      findings: [{ title: 'node cli.mjs does not exist', why: 'the request asks for it', blocking: true, proof: { script: 'test -f cli.mjs || echo "DEFECT: there is no cli.mjs"' } }],
    };
    const { end, run, jobs } = await play({
      contract: [{ say: contractOf([VALUES, ERRORS]) }],
      judge: [forgetful],
      work: [{ run: GOOD, say: DONE }],
      diff: [approve(2)],
      behaviour: [approve(2)],
      request: [{ say: missing }],
      refute: [{ say: { verdicts: [{ finding: 1, verdict: 'real', reason: 'the request names the command' }] } }],
    });
    expect(run.tree!.leaves[0]!.state.at).toBe('merged');
    expect(end.status).toBe('partial');
    expect(end.reason).toMatch(/cli\.mjs does not exist/u);
    expect(jobs('work')[1]!.prompt).toContain('DEFECT: there is no cli.mjs');
  }, 120_000);

  it('lets a later worker build what the acceptance missed', async () => {
    const missing = { checked: [], findings: [{ title: 'no command', why: 'asked for', blocking: true, proof: { script: 'test -f cli.mjs || echo DEFECT: missing' } }] };
    const { end, project } = await play({
      contract: [{ say: contractOf([VALUES, ERRORS]) }],
      judge: [{ run: VALUES_CHECK + ERRORS_CHECK, say: { checks: [check('values', 'C1'), check('errors', 'C2')] } }],
      work: [{ run: GOOD, say: DONE }, { run: CLI, say: DONE }],
      request: [{ say: missing }, approve(2)],
      refute: [{ say: { verdicts: [] } }],
    });
    expect(end.status).toBe('succeeded');
    expect(git(project, 'diff', '--name-only', 'main', 'ultra/r1').split('\n')).toEqual(['cli.mjs', 'src/roman.mjs']);
  }, 120_000);

  it('adds a requirement the first model left out, but only with a real quote', async () => {
    const { run } = await play({
      contract: [{ say: contractOf([VALUES, ERRORS]) }],
      gaps: [{ say: { missing: [
        { quote: 'node cli.mjs 14  prints XIV', text: 'node cli.mjs 14 prints XIV', proof: 'machine' },
        { quote: 'must be fast', text: 'it converts a million numbers per second', proof: 'machine' },
      ], wrong: [] } }],
    });
    const { contract } = run;
    expect(contract.at === 'ready' && contract.contract.criteria.map(({ text }) => text)).toEqual([VALUES.text, ERRORS.text, COMMAND.text]);
  }, 120_000);

  it('does not trust a check that passes before anything is built', async () => {
    const lazy: Part = { run: write('values', '') + ERRORS_CHECK + COMMAND_CHECK, say: JUDGE.say };
    const { end, run, jobs } = await play({ judge: [lazy, JUDGE] });
    expect(end.status).toBe('succeeded');
    expect(jobs('judge')[1]!.prompt).toMatch(/values: it passes although nothing has been built/u);
    expect(run.judge).toMatchObject({ at: 'ready', version: 2 });
    // One that never learns is left out, and the report does not call it checked.
    const never = await play({ judge: [lazy] });
    expect(standing(never.run).map(({ state }) => state)).toEqual(['reviewed', 'checked', 'checked']);
  }, 120_000);

  it('goes on with the checks of a judge that ran out of room, instead of paying for them again', async () => {
    const cut = { run: JUDGE.run, say: '', end: 'budget' };
    const rest = { run: 'test -f ultra-judge/hidden/values.mjs && test -f ultra-judge/hidden/command.mjs', say: JUDGE.say };
    const { end, jobs } = await play({ judge: [cut, rest] });
    expect(end.status).toBe('succeeded');
    const [first, second] = jobs('judge');
    expect(first!.prompt).not.toContain('An earlier attempt');
    expect(second!.prompt).toContain('An earlier attempt');
  }, 60_000);

  it('corrects a wrong check when an arbiter finds it, instead of bending the product', async () => {
    const wrong: Part = { run: write('values', `import { roman } from '../../src/roman.mjs';\nif (roman(4) !== 'IIII') process.exit(1);`) + ERRORS_CHECK + COMMAND_CHECK, say: JUDGE.say };
    const { end, run, jobs } = await play({
      judge: [wrong, JUDGE],
      dispute: [{ say: { checks: [{ id: 'values', fault: 'check', reason: 'the numeral of 4 is IV, the check wants IIII' }] } }],
    });
    expect(end.status).toBe('succeeded');
    expect(jobs('judge')[1]!.prompt).toMatch(/the check wants IIII/u);
    expect(run.tree!.leaves).toHaveLength(1);
    expect(leavesOf(run.tree!)[0]!.spec.judge).toBe('v2');
  }, 120_000);

  it('asks once, waits without work, and starts over when the answer changes the goal', async () => {
    const questions = [{ question: 'Lower case too?', options: ['yes', 'no'], default: 'no' }];
    const asking: Play = { contract: [{ say: contractOf([VALUES, ERRORS, COMMAND], { questions }) }] };
    const answered = await play(asking, { ask: true }, [{ id: 'm1', kind: 'answer', body: { Q1: 'yes' } }]);
    expect(answered.end.status).toBe('succeeded');
    expect(answered.log.filter(({ type }) => type === 'rest.started')).toHaveLength(1);
    expect(answered.jobs('contract')[1]!.prompt).toContain('Lower case too? yes');
    const silent = await play(asking);
    expect(silent.jobs('contract')).toHaveLength(1);
    expect(silent.jobs('work')[0]!.prompt).toContain('Lower case too? no (default)');
  }, 120_000);

  it('ends honestly when the limits are reached', async () => {
    // 0.01 per call: enough for the plan, not for a worker.
    const { end, branch } = await play({}, {}, [], 0.15);
    expect(end).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/limits/u) });
    expect(branch).toBe('');
  }, 120_000);

  it('refuses to start when the project is already red and --allow-red-baseline is not given', async () => {
    // lint is `exit 1` in PROJECT, so the baseline is red.
    const { end, branch } = await play({}, { allowRedBaseline: false });
    expect(end).toMatchObject({ status: 'blocked', reason: expect.stringMatching(/already red|--allow-red-baseline/u) });
    expect(branch).toBe('');
  }, 120_000);

  it('proceeds despite a red baseline when --allow-red-baseline is given, and records the decision', async () => {
    const { end, run: state } = await play({}, { allowRedBaseline: true });
    expect(end.status).toBe('succeeded');
    expect(state.before).toMatchObject({ red: ['lint'] });
    expect(state.tree!.decisions).toContainEqual({
      id: 'red-baseline',
      text: 'Proceed despite a red baseline',
      reason: 'Pre-existing red tests are not a blocker: the user passed --allow-red-baseline.',
      area: 'root',
    });
  }, 120_000);
});
