import { describe, expect, it } from 'vitest';

import { kindOf, tileStrToKind } from '@contracts/tiles.js';
import type { Seat } from '@contracts/actions.js';
import type { TileStr } from '@contracts/tiles.js';

import { applyAction } from '@engine/index.js';
import { stackedGameFrom } from '@engine/testkit.js';
import type { GameState } from '@engine/index.js';

import { calledTileKind, chooseCall, chooseKan, shouldDeclareKyuushu } from './calls.js';
import { knobsFor } from './knobs.js';
import { hasOpenYaku, planMeldsOf, reachablePlans, valueHonours } from './yaku-intent.js';
import { contextOf, decideFor, optionsOf } from '../testkit.js';

const NORMAL = knobsFor('normal');

/** Seat 0 discards `tile` from its hand, opening a call window for everyone else. */
function discardInto(state: GameState, tile: TileStr): void {
  applyAction(state, 0, { type: 'draw' });
  const held = state.hands[0].concealed.find((id) => kindOf(id) === tileStrToKind(tile));
  if (held === undefined) throw new Error(`seat 0 does not hold ${tile}`);
  applyAction(state, 0, { type: 'discard', tile: held });
}

function callFor(state: GameState, seat: Seat, folding = false): ReturnType<typeof chooseCall> {
  return chooseCall(contextOf(state, seat), optionsOf(state, seat), {
    knobs: NORMAL,
    threats: [],
    folding,
  });
}

describe('chooseCall', () => {
  it('pons a value honour even when the hand is no closer to a win', () => {
    const state = stackedGameFrom({
      hands: ['123p456p789p123s5z', '55z123m456m789m12p'],
      draws: '9s',
    });
    discardInto(state, '5z');

    const call = callFor(state, 1);
    expect(call?.type).toBe('pon');
    // …and the policy as a whole takes it.
    expect(decideFor(state, 1).type).toBe('pon');
  });

  it('refuses a chi that would leave the hand with no yaku', () => {
    // 123m would put a terminal in the meld (no tanyao), the hand spans three suits (no honitsu),
    // a chi kills toitoi, and the lone 7z cannot become yakuhai. Nothing is left to win with.
    const state = stackedGameFrom({
      hands: ['3m123p456p789p123s', '12m456m123p45s99s7z'],
      draws: '9s',
    });
    discardInto(state, '3m');

    const options = optionsOf(state, 1);
    expect(options.some((option) => option.type === 'chi')).toBe(true);
    expect(callFor(state, 1)).toBeNull();
    expect(decideFor(state, 1)).toEqual({ type: 'pass' });
  });

  it('takes a chi that improves shanten and keeps tanyao alive', () => {
    const state = stackedGameFrom({
      hands: ['2m123p456p789p123s', '34m456m234p45s88s5z'],
      draws: '9s',
    });
    discardInto(state, '2m');

    const call = callFor(state, 1);
    expect(call?.type).toBe('chi');
  });

  it('passes on everything while folding', () => {
    const state = stackedGameFrom({
      hands: ['123p456p789p123s5z', '55z123m456m789m12p'],
      draws: '9s',
    });
    discardInto(state, '5z');
    expect(callFor(state, 1, true)).toBeNull();
  });

  it('has nothing to decide outside a call window', () => {
    const state = stackedGameFrom({ hands: ['123m456m789m1122p'], draws: '5z' });
    applyAction(state, 0, { type: 'draw' });
    expect(calledTileKind(contextOf(state, 0))).toBeNull();
    expect(callFor(state, 0)).toBeNull();
  });

  it('names the tile the window is about', () => {
    const state = stackedGameFrom({
      hands: ['123p456p789p123s5z', '55z123m456m789m12p'],
      draws: '9s',
    });
    discardInto(state, '5z');
    expect(calledTileKind(contextOf(state, 1))).toBe(tileStrToKind('5z'));
  });
});

describe('chooseKan', () => {
  it('takes an ankan that costs the hand nothing', () => {
    const state = stackedGameFrom({ hands: ['111234m456p789s5z'], draws: '1m' });
    applyAction(state, 0, { type: 'draw' });

    const kan = chooseKan(contextOf(state, 0), optionsOf(state, 0), { folding: false });
    expect(kan).toEqual({ type: 'ankan', kind: tileStrToKind('1m') });
    expect(decideFor(state, 0)).toEqual({ type: 'ankan', kind: tileStrToKind('1m') });
  });

  it('declines an ankan that would cost shanten', () => {
    // Six pairs is one away from chiitoitsu; kanning the 1m throws that away for a worse shape.
    const state = stackedGameFrom({ hands: ['111m22m33p44p55s66s'], draws: '1m' });
    applyAction(state, 0, { type: 'draw' });

    const options = optionsOf(state, 0);
    expect(options.some((option) => option.type === 'ankan')).toBe(true);
    expect(chooseKan(contextOf(state, 0), options, { folding: false })).toBeNull();
  });

  it('never kans while folding', () => {
    const state = stackedGameFrom({ hands: ['111234m456p789s5z'], draws: '1m' });
    applyAction(state, 0, { type: 'draw' });
    expect(chooseKan(contextOf(state, 0), optionsOf(state, 0), { folding: true })).toBeNull();
  });
});

describe('shouldDeclareKyuushu', () => {
  it('takes the redeal on a scattered nine-terminal hand', () => {
    const state = stackedGameFrom({ hands: ['19m19p19s123z4567s'], draws: '8s' });
    applyAction(state, 0, { type: 'draw' });

    expect(optionsOf(state, 0).some((option) => option.type === 'kyuushu')).toBe(true);
    expect(shouldDeclareKyuushu(contextOf(state, 0))).toBe(true);
    expect(decideFor(state, 0)).toEqual({ type: 'kyuushu' });
  });

  it('plays on when the hand is a real kokushi attempt', () => {
    const state = stackedGameFrom({ hands: ['119m19p19s123456z'], draws: '7z' });
    applyAction(state, 0, { type: 'draw' });

    expect(optionsOf(state, 0).some((option) => option.type === 'kyuushu')).toBe(true);
    expect(shouldDeclareKyuushu(contextOf(state, 0))).toBe(false);
    expect(decideFor(state, 0).type).not.toBe('kyuushu');
  });
});

describe('yaku intent', () => {
  function plansFor(hand: string, draw: string, slack = 2): Set<string> {
    const state = stackedGameFrom({ hands: [hand], draws: draw });
    applyAction(state, 0, { type: 'draw' });
    const context = contextOf(state, 0);
    return reachablePlans(context, context.counts, planMeldsOf(context.me.melds), slack);
  }

  it('sees a closed hand as menzen', () => {
    expect(plansFor('123m456m789m1122p', '5z').has('menzen')).toBe(true);
  });

  it('sees a yakuhai pair as a plan', () => {
    // Seat 0 is the dealer, so 1z is its seat wind as well as the round wind.
    expect(plansFor('11z123m456m789m12p', '5s').has('yakuhai')).toBe(true);
    expect(plansFor('12z123m456m789m12p', '5s').has('yakuhai')).toBe(false);
  });

  it('sees tanyao only while every terminal can still go', () => {
    expect(plansFor('234m456m345p678s2s', '5s').has('tanyao')).toBe(true);
    expect(plansFor('123m456m789m123p9s', '9m', 0).has('tanyao')).toBe(false);
  });

  it('sees honitsu and chinitsu from one suit plus honours', () => {
    const honitsu = plansFor('123456789m11z22z', '5m');
    expect(honitsu.has('honitsu')).toBe(true);
    const chinitsu = plansFor('1234567899m123m', '5m');
    expect(chinitsu.has('chinitsu')).toBe(true);
  });

  it('sees toitoi only while no run has been called', () => {
    expect(plansFor('11m22m33p44p55s66s7z', '7z').has('toitoi')).toBe(true);
  });

  it('knows which plans survive opening the hand', () => {
    expect(hasOpenYaku(new Set(['menzen']))).toBe(false);
    expect(hasOpenYaku(new Set(['menzen', 'tanyao']))).toBe(true);
    expect(hasOpenYaku(new Set())).toBe(false);
  });

  it('counts the dealer’s value honours', () => {
    const state = stackedGameFrom({ hands: ['123m456m789m1122p'], draws: '5z' });
    applyAction(state, 0, { type: 'draw' });
    const honours = valueHonours(contextOf(state, 0));
    // Dealer in the East round: 1z is both winds, plus the three dragons.
    expect([...honours].sort((a, b) => a - b)).toEqual(
      (['1z', '5z', '6z', '7z'] as TileStr[]).map(tileStrToKind).sort((a, b) => a - b),
    );
  });
});
