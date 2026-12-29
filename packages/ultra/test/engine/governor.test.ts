import { describe, expect, it } from 'vitest';
import { type Action, type GovernorConfig, admit, initialState } from '../../src/engine/index.js';

const ESTIMATE = { usd: 0.05, tokens: 5000, requests: 1 };

const config = (roles: GovernorConfig['roles']): GovernorConfig => ({
  endpoints: [],
  roles,
  agents: 4,
  checks: 3,
  reserve: 0.25,
});

const review = (key: string, avoid: readonly string[] | undefined): Action => ({
  key,
  kind: 'model',
  input: null,
  slot: 'agent',
  model: { role: 'critic', purpose: 'prove', estimate: ESTIMATE, ...(avoid ? { avoid } : {}) },
});

const start = (action: Action, roles: GovernorConfig['roles']) => {
  const admission = admit(initialState(), [action], config(roles), 1000);
  expect(admission.blocked).toEqual([]);
  const begun = admission.start.find((entry) => entry.action.key === action.key);
  expect(begun?.model).toBeDefined();
  return begun!.model!;
};

describe('the governor and the wish for another model', () => {
  it('picks an avoided model only when nothing else is configured, and says it is a self-review', () => {
    // One model for every role: the critic cannot get a model other than the author's.
    const model = start(review('contract/critic-1', ['solo']), { default: [{ model: 'solo', endpoint: 'free' }] });
    expect(model).toMatchObject({ role: 'critic', model: 'solo', endpoint: 'free', selfReview: true });
  });

  it('marks a choice as self-review only when the avoided model is the one picked', () => {
    const model = start(review('contract/critic-1', ['a']), {
      default: [{ model: 'a', endpoint: 'free' }, { model: 'b', endpoint: 'free' }],
    });
    expect(model).toMatchObject({ role: 'critic', model: 'b' });
    expect(model.selfReview).toBeUndefined();
  });

  it('leaves a choice without the mark when the action asked for no other model', () => {
    const model = start(review('build/core/1/work', undefined), { default: [{ model: 'solo', endpoint: 'free' }] });
    expect(model).toMatchObject({ role: 'critic', model: 'solo' });
    expect(model.selfReview).toBeUndefined();
  });

  it('marks a worker that has to try the same model again, too', () => {
    // The mark is a fact about the choice; which surfaces name it is up to them.
    const action: Action = {
      key: 'build/core/2/work',
      kind: 'model',
      input: null,
      slot: 'agent',
      model: { role: 'worker', purpose: 'build', estimate: ESTIMATE, avoid: ['solo'] },
    };
    const model = start(action, { default: [{ model: 'solo', endpoint: 'free' }] });
    expect(model).toMatchObject({ role: 'worker', model: 'solo', selfReview: true });
  });
});