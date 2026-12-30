import { describe, expect, it } from 'vitest';
import { replay, type EngineEvent } from '../../src/engine/index.js';
import { board, drawBoard, readBoard, report, runPolicy, tell, type Board } from '../../src/policy/index.js';
import { git } from '../node/helpers.js';
import { GOOD, type Part, type Play } from './leaf-lab.js';
import { approve, check, CLI, COMMAND, contractOf, criterion, DONE, ERRORS, ERRORS_CHECK, JUDGE, play, VALUES, VALUES_CHECK } from './run-lab.js';

const seen = (log: readonly EngineEvent[], alive = true): Board => {
  const { engine, policy } = replay(runPolicy, log);
  return board(policy!, engine!, { now: log.at(-1)!.at, alive });
};
/** The log up to and with the start of this step. */
const until = (log: readonly EngineEvent[], key: string): readonly EngineEvent[] => log.slice(0, log.findIndex((event) => event.type === 'effect.intent' && event.action.key === key) + 1);

const PLAN: Part = { say: { tasks: [
  { id: 'core', goal: 'Write the function. It is small.', completes: ['C1', 'C2'], scope: ['src/**'] },
  { id: 'cli', goal: 'Write the command', completes: ['C3'], scope: ['cli.mjs'], after: ['core'] },
] } };

const goal = 'Write roman(n) in src/roman.mjs for 1 to 3999. Everything else throws a RangeError.';
const WISH = 'I also want a command: node cli.mjs 14 prints XIV';

/** First only the function is asked for; the command comes later, as a steer on the way. */
const LATER: Play = {
  contract: [{ say: contractOf([VALUES, ERRORS]) }],
  judge: [{ run: VALUES_CHECK + ERRORS_CHECK, say: { checks: [check('values', 'C1'), check('errors', 'C2')] } }, JUDGE],
  clerk: [{ say: { add: [COMMAND], change: [], drop: [], interfaces: { add: ['node cli.mjs <n>'] }, summary: 'a command is added' } }],
  work: [{ run: GOOD, say: DONE }, { run: CLI, say: DONE }],
};

const VIEW: Board = {
  runId: 'r1', title: 'invoice-import', status: 'running', proven: 7, total: 11, usd: 1.84, limitUsd: 5, elapsedMs: 11_520_000,
  now: ['Reading credit notes · second attempt after: a rounding error'], proof: ['7 of 11 checks pass, with 3 parts put together'], next: ['Bank export', 'The full check of the finished product'], you: ['Nothing needed'],
};

describe('the board', () => {
  it('says at every moment what is proven, what happens, and what the user has to do', async () => {
    const { log } = await play({ plan: [PLAN], work: [{ run: GOOD, say: DONE, for: 'the function' }, { run: CLI, say: DONE, for: 'the command' }] });
    const early = seen(until(log, 'build/core/1/work'));
    expect(early).toMatchObject({ title: 'roman-numbers', status: 'running', proven: 0, total: 3, you: ['Nothing needed'] });
    expect(early.now).toEqual(['Write the function · being built']);
    expect(early.next).toEqual(['Write the command', 'The full check of the finished product']);
    const late = seen(until(log, 'build/cli/1/work'));
    expect(late).toMatchObject({ proven: 2, proof: ['2 of 3 checks pass, with 1 part put together'], now: ['Write the command · being built'] });
    expect(seen(log)).toMatchObject({ status: 'succeeded', proven: 3, next: [], you: ['Look at the branch ultra/r1, then merge it if you like it'] });
    expect(seen(until(log, 'build/cli/1/work'), false)).toMatchObject({ status: 'left', you: ['Go on with: alran ultra resume r1'] });
  }, 120_000);

  it('remembers what the user steered in, with when it was said and what became of it', async () => {
    const { log, run } = await play(LATER, { goal }, [{ id: 'm1', kind: 'steer', body: WISH, during: 'build/all/1/work' }]);
    // While the clerk reads the words, the board shows them as waiting.
    const waiting = seen(until(log, 'steer/1-1'));
    expect(waiting.you).toEqual([
      'Nothing needed',
      expect.stringMatching(/^\d{2}:\d{2} · "I also want a command: node cli\.mjs 14 prints XIV" · pending$/u),
    ]);
    // Once the contract has taken them in, the board says so.
    expect(seen(log).you).toEqual([
      'Look at the branch ultra/r1, then merge it if you like it',
      expect.stringMatching(/^\d{2}:\d{2} · "I also want a command: node cli\.mjs 14 prints XIV" · applied$/u),
    ]);
    expect(run.said).toEqual([{ text: WISH, at: expect.any(Number), state: 'applied' }]);
  }, 120_000);

  it('says noted when the words change nothing in the contract', async () => {
    const { log, run } = await play({ ...LATER, clerk: [{ say: 'no idea' }] }, { goal }, [], 50, undefined, [{ id: 'm1', kind: 'steer', body: WISH }]);
    expect(run.said).toEqual([{ text: WISH, at: expect.any(Number), state: 'noted' }]);
    expect(seen(log).you.at(-1)).toMatch(/^\d{2}:\d{2} · "I also want a command: node cli\.mjs 14 prints XIV" · noted$/u);
  }, 120_000);

  it('says rejected, and why, when no model can make sense of the words', async () => {
    const { log, run } = await play({ ...LATER, clerk: [{ end: 'error' }] }, { goal }, [], 50, undefined, [{ id: 'm1', kind: 'steer', body: WISH }]);
    expect(run.said).toEqual([{ text: WISH, at: expect.any(Number), state: 'rejected', reason: 'the agent failed' }]);
    expect(seen(log).you.at(-1)).toMatch(/^\d{2}:\d{2} · "I also want a command: node cli\.mjs 14 prints XIV" · rejected: the agent failed$/u);
  }, 120_000);

  it('says self-review, not independent when the only model reviews the work that wrote it', async () => {
    // One model for every role: every review is by the author's own model (issue #153).
    const { log } = await play(
      { plan: [PLAN], work: [{ run: GOOD, say: DONE, for: 'the function' }, { run: CLI, say: DONE, for: 'the command' }] },
      {}, [], 50, undefined, undefined,
      { roles: { default: [{ model: 'solo', endpoint: 'free' }] } },
    );

    // The contract critic is the first review, and it is by the contract writer's own model.
    const firstCritic = log.find((event) => event.type === 'effect.intent' && /^contract\/critic-\d+$/u.test(event.action.key));
    expect(firstCritic).toBeDefined();
    const critic = until(log, firstCritic!.action.key);
    const begun = critic.at(-1)!;
    expect(begun.type === 'effect.intent' && begun.model?.selfReview).toBe(true);
    expect(tell(begun).join('\n')).toContain('self-review, not independent: the same model compares that with your request');
    expect(seen(critic).now).toContain('Self-review, not independent: the same model compares that with your request');

    // A leaf review says so on the board too, next to the task being checked.
    const review = log.find(
      (event) => event.type === 'effect.intent' && /\/review-\w+-\d+$/u.test(event.action.key) && event.model?.selfReview === true,
    );
    expect(review).toBeDefined();
    const checking = until(log, review!.action.key);
    expect(seen(checking).now).toContain('Write the function · being checked (self-review, not independent)');
    expect(tell(review!).join('\n')).toContain('core: reviewing the change (self-review, not independent)');
  }, 120_000);

  it('asks for the look of the user where no machine and no reviewer can judge', async () => {
    const look = criterion('the output is a pleasure to read', { proof: 'human' });
    const { log } = await play({ contract: [{ say: contractOf([VALUES, ERRORS, COMMAND, look]) }], diff: [approve(4)], behaviour: [approve(4)], request: [approve(4)] });
    const view = seen(log);
    expect([view.proven, view.total]).toEqual([3, 3]);
    expect(view.you).toContain(`Only you can judge: ${look.text}`);
  }, 120_000);

  it('fits the screen without color, and never cuts what the user has to do', () => {
    expect(drawBoard(VIEW)).toEqual([
      'Ultra  invoice-import                    7 of 11 proven    $1.84 of $5    3h 12m',
      'Now    Reading credit notes · second attempt after: a rounding error',
      'Proof  7 of 11 checks pass, with 3 parts put together',
      'Next   Bank export',
      '       The full check of the finished product',
      'You    Nothing needed',
    ]);
    const long = { ...VIEW, title: '\u8ACB\u6C42\u66F8'.repeat(30), now: Array.from({ length: 9 }, (_, n) => `\u001B[31mtask ${String(n)}\u001B[0m ${'x'.repeat(100)}\u0007`), you: [`Say how to go on: ${'word '.repeat(40)}end`] };
    for (const width of [80, 60, 40]) {
      const lines = drawBoard(long, width);
      // eslint-disable-next-line no-control-regex
      expect(lines.join('')).not.toMatch(/[\u0000-\u001F\u007F]/u);
      for (const line of lines) expect([...line].reduce((sum, char) => sum + (/[\u3000-\u9FFF]/u.test(char) ? 2 : 1), 0)).toBeLessThanOrEqual(width);
      expect(lines.join('\n')).toContain('and 6 more');
      expect(lines.at(-1)).toMatch(/end$/u);
    }
  });

  it('can be read aloud', () => {
    expect(readBoard(VIEW)).toEqual([
      'Ultra run invoice-import, running. 7 of 11 criteria are proven. 1.84 dollars used of 5. Time: 3h 12m.',
      'Now: Reading credit notes, second attempt after: a rounding error.',
      'Proof: 7 of 11 checks pass, with 3 parts put together.',
      'Next: Bank export. The full check of the finished product.',
      'For you to do: Nothing needed.',
    ]);
  });
});

describe('the report', () => {
  it('shows the result, the proof, what is open, the lessons and the cost', async () => {
    const say = { ...DONE, surprises: ['npm run lint always fails here'], concerns: ['zero is not described anywhere'] };
    const { log, project } = await play({ work: [{ run: `${GOOD}\n${CLI}`, say }] });
    const { engine, policy } = replay(runPolicy, log);
    const text = report(policy!, engine!);
    expect(text).toContain('**succeeded**: all 3 criteria hold. 3 of 3 criteria are proven.');
    expect(text).toContain('git merge ultra/r1');
    expect(text).toMatch(/\*\*C1\*\*: roman\(n\) returns the numeral.*\n {2}- proven by a machine/u);
    expect(text).toContain('A worker says: zero is not described anywhere');
    expect(text).toContain('Red before this run already, and not looked at: `lint`');
    expect(text).toMatch(/Lessons you could keep[\s\S]*npm run lint always fails here/u);
    expect(text).toMatch(/\| worker \| \$/u);
    expect(text).not.toContain('SECRET');
    expect(git(project, 'status', '--porcelain')).toBe('');
  }, 120_000);

  it('says plainly what is not proven', async () => {
    const { log } = await play({ work: [{ run: GOOD, say: DONE }] });
    const { engine, policy } = replay(runPolicy, log);
    const text = report(policy!, engine!);
    expect(engine!.finished!.status).not.toBe('succeeded');
    expect(text).toMatch(/\*\*C3\*\*: node cli\.mjs 14 prints XIV\n {2}- \*\*not proven\*\*/u);
    expect(text).toContain('Not proven: node cli.mjs 14 prints XIV');
  }, 120_000);
});
