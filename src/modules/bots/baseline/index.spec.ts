import { describe, expect, it } from 'vitest';

import { kindOf, tileStrToKind } from '@contracts/tiles.js';

import { applyAction } from '@engine/index.js';
import { stackedGameFrom } from '@engine/testkit.js';

import { BaselineV1Policy, baselineV1Factory } from './index.js';
import { BASELINE_KNOBS } from './knobs.js';
import { NEVER_MISTAKES, decideFor, optionsOf, viewOf } from '../testkit.js';

describe('baseline_v1', () => {
  it('always takes a tsumo', () => {
    // 123m456m789m + 22p34p drawn into 234p + 22p: a complete hand.
    const state = stackedGameFrom({ hands: ['123m456m789m22p34p'], draws: '2p' });
    applyAction(state, 0, { type: 'draw' });
    expect(optionsOf(state, 0).some((option) => option.type === 'tsumo')).toBe(true);
    expect(decideFor(state, 0)).toEqual({ type: 'tsumo' });
  });

  it('always takes a ron', () => {
    const state = stackedGameFrom({
      hands: ['1s234m567m234p567p', '111z456m789m123p1s'],
      draws: '9m',
    });
    applyAction(state, 0, { type: 'draw' });
    const one = state.hands[0].concealed.find((tile) => kindOf(tile) === tileStrToKind('1s'))!;
    applyAction(state, 0, { type: 'discard', tile: one });

    expect(optionsOf(state, 1).some((option) => option.type === 'ron')).toBe(true);
    expect(decideFor(state, 1)).toEqual({ type: 'ron' });
  });

  it('answers every prompt with one of the options it was given', () => {
    // The seam's contract: whatever the situation, the answer is in `options`. A policy that
    // returns something else is answered for by the table, which is a bug rather than a fallback.
    const state = stackedGameFrom({ hands: ['19m19p19s123z4567s'], draws: '8s' });
    applyAction(state, 0, { type: 'draw' });
    const options = optionsOf(state, 0);
    expect(options).toContainEqual(decideFor(state, 0));
  });

  it('refuses a prompt with nothing to choose from', () => {
    const state = stackedGameFrom({ hands: ['19m19p19s123z4567s'], draws: '8s' });
    applyAction(state, 0, { type: 'draw' });
    const policy = new BaselineV1Policy('normal', BASELINE_KNOBS.normal, NEVER_MISTAKES);
    expect(() => policy.decide({ view: viewOf(state, 0), options: [], deadlineMs: 10 })).toThrow(
      RangeError,
    );
  });

  it('refuses a view with no seat', () => {
    const state = stackedGameFrom({ hands: ['19m19p19s123z4567s'], draws: '8s' });
    applyAction(state, 0, { type: 'draw' });
    const policy = new BaselineV1Policy('normal', BASELINE_KNOBS.normal, NEVER_MISTAKES);
    const spectator = { ...viewOf(state, 0), mySeat: null };
    expect(() =>
      policy.decide({ view: spectator, options: optionsOf(state, 0), deadlineMs: 10 }),
    ).toThrow(RangeError);
  });
});

describe('baselineV1Factory', () => {
  it('builds a policy at the requested level with the profile’s params', () => {
    const policy = baselineV1Factory({
      level: 'easy',
      params: { mistakePerMille: 0 },
      rng: NEVER_MISTAKES,
    });
    expect(policy.key).toBe('baseline_v1');
    expect(policy.level).toBe('easy');
  });
});
