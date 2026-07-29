import { describe, expect, it } from 'vitest';

import { tileStrToKind } from '@contracts/tiles.js';
import type { TileStr } from '@contracts/tiles.js';

import { applyAction } from '@engine/index.js';
import { stackedGameFrom } from '@engine/testkit.js';
import type { GameState } from '@engine/index.js';

import type { Threat } from './danger.js';
import { knobsFor } from './knobs.js';
import { chooseRiichi, evaluateRiichi, riichiOptions, shouldFold } from './riichi.js';
import { contextOf, decideFor, optionsOf } from '../testkit.js';

const NORMAL = knobsFor('normal');
const EASY = knobsFor('easy');
const THREAT: Threat[] = [{ seat: 1, genbutsu: new Set() }];

function turnFor(hand: string, draw: string, dora?: string): GameState {
  const state = stackedGameFrom({
    hands: [hand],
    draws: draw,
    ...(dora === undefined ? {} : { dora }),
  });
  applyAction(state, 0, { type: 'draw' });
  return state;
}

describe('shouldFold', () => {
  it('never folds with nobody in riichi', () => {
    const context = contextOf(turnFor('123m456m147p258s9m', '3z'), 0);
    expect(context.shanten).toBeGreaterThanOrEqual(NORMAL.foldShanten);
    expect(shouldFold(context, [], NORMAL)).toBe(false);
  });

  it('never folds from tenpai', () => {
    const context = contextOf(turnFor('123m456m789m1122p', '5z'), 0);
    expect(context.shanten).toBe(0);
    expect(shouldFold(context, THREAT, NORMAL)).toBe(false);
  });

  it('folds a hand two or more away', () => {
    const context = contextOf(turnFor('123m456m147p258s9m', '3z'), 0);
    expect(context.shanten).toBeGreaterThanOrEqual(2);
    expect(shouldFold(context, THREAT, NORMAL)).toBe(true);
  });

  it('folds one-shanten only when the hand is worth nothing', () => {
    const worthless = contextOf(turnFor('123m456m789m124p5z', '9s'), 0);
    expect(worthless.shanten).toBe(1);
    expect(worthless.doraCount).toBe(0);
    expect(shouldFold(worthless, THREAT, NORMAL)).toBe(true);

    // The same shape with a dora in it pushes.
    const valuable = contextOf(turnFor('123m456m789m124p5z', '9s', '7z'), 0);
    expect(valuable.shanten).toBe(1);
    expect(valuable.doraCount).toBe(1);
    expect(shouldFold(valuable, THREAT, NORMAL)).toBe(false);
  });

  it('keeps pushing on easy where normal would give up', () => {
    const context = contextOf(turnFor('123m456m789m147p5z', '9s'), 0);
    expect(context.shanten).toBe(2);
    expect(shouldFold(context, THREAT, NORMAL)).toBe(true);
    expect(shouldFold(context, THREAT, EASY)).toBe(false);
  });
});

describe('chooseRiichi', () => {
  /**
   * 123m456m789m + 222p34p, drawn into a complete hand.
   *
   * The engine offers several riichi discards here because a completed hand may decline the win
   * and declare instead (`docs/01-ruleset.md` §6, and the M1 note on it), which makes this the
   * cheapest fixture with more than one wait to choose between.
   */
  function multiWayTenpai(): GameState {
    return turnFor('123m456m789m22p34p', '2p');
  }

  it('declares on the widest wait', () => {
    const state = multiWayTenpai();
    const context = contextOf(state, 0);
    const options = optionsOf(state, 0);
    const candidates = evaluateRiichi(context, riichiOptions(options), {
      knobs: NORMAL,
      threats: [],
    });
    expect(candidates.length).toBeGreaterThan(1);
    expect(new Set(candidates.map((candidate) => candidate.waitTiles)).size).toBeGreaterThan(1);

    const widest = Math.max(...candidates.map((candidate) => candidate.waitTiles));
    const chosen = chooseRiichi(context, options, { knobs: NORMAL, threats: [] });
    expect(chosen).not.toBeNull();
    expect(candidates.find((c) => c.action.tile === chosen!.tile)!.waitTiles).toBe(widest);
  });

  it('is what the policy actually plays', () => {
    // Same shape, drawn into a tenpai that is not already a win, so nothing outranks the riichi.
    const state = turnFor('123m456m789m22p34p', '9s');
    expect(decideFor(state, 0)).toEqual({ type: 'discard', tile: '9s', riichi: true });
  });

  it('reports the wait, its size and its furiten status', () => {
    const state = turnFor('123m456m789m22p34p', '9s');
    const context = contextOf(state, 0);
    const candidates = evaluateRiichi(context, riichiOptions(optionsOf(state, 0)), {
      knobs: NORMAL,
      threats: [],
    });
    const ryanmen = candidates.find((candidate) => candidate.action.tile === '9s')!;

    expect(ryanmen.waitKinds).toEqual((['2p', '5p'] as TileStr[]).map(tileStrToKind));
    // Two 2p held and four 5p unseen.
    expect(ryanmen.waitTiles).toBe(6);
    expect(ryanmen.furiten).toBe(false);
  });

  it('stays quiet when the hand is already worth a mangan', () => {
    const state = multiWayTenpai();
    const context = contextOf(state, 0);
    const options = optionsOf(state, 0);
    // The knob, not the hand: `riichiSkipDora` is what "already worth a mangan-plus" means here.
    expect(
      chooseRiichi(context, options, { knobs: { ...NORMAL, riichiSkipDora: 0 }, threats: [] }),
    ).toBeNull();
  });

  it('counts real dora against declaring', () => {
    // Indicator 7z makes 5z dora; the hand holds three of them.
    const state = turnFor('555z123m456m789m1p', '9p', '7z');
    const context = contextOf(state, 0);
    expect(context.doraCount).toBe(3);
    expect(
      chooseRiichi(context, optionsOf(state, 0), {
        knobs: { ...NORMAL, riichiSkipDora: 3 },
        threats: [],
      }),
    ).toBeNull();
    expect(
      chooseRiichi(context, optionsOf(state, 0), { knobs: NORMAL, threats: [] }),
    ).not.toBeNull();
  });

  it('declines a thin wait late in the hand', () => {
    const state = turnFor('555z123m456m789m1p', '9p');
    const context = contextOf(state, 0);
    const options = optionsOf(state, 0);
    const late = { ...NORMAL, lateWallRemaining: 999, riichiMinWaitLate: 4 };
    // Every option here is a tanki: three tiles at most.
    expect(chooseRiichi(context, options, { knobs: late, threats: [] })).toBeNull();
    expect(chooseRiichi(context, options, { knobs: NORMAL, threats: [] })).not.toBeNull();
  });

  it('has nothing to declare when riichi is not offered', () => {
    const state = turnFor('123m456m147p258s9m', '3z');
    expect(riichiOptions(optionsOf(state, 0))).toEqual([]);
    expect(
      chooseRiichi(contextOf(state, 0), optionsOf(state, 0), { knobs: NORMAL, threats: [] }),
    ).toBeNull();
  });
});
