import { describe, expect, it } from 'vitest';

import { tileStrToKind } from '@contracts/tiles.js';
import type { DiscardAction } from '@contracts/actions.js';
import type { TileStr } from '@contracts/tiles.js';

import { applyAction, legalActions, shanten } from '@engine/index.js';
import { passAll, stackedGameFrom } from '@engine/testkit.js';
import type { GameState } from '@engine/index.js';

import { improvementCandidates, ukeire } from './context.js';
import { dangerOf, threatsIn } from './danger.js';
import { buildCandidates, chooseDiscard, discardOptions, pickWithMistake } from './discard.js';
import type { DiscardCandidate } from './discard.js';
import { BASELINE_KNOBS, knobsFor } from './knobs.js';
import {
  ALWAYS_MISTAKES,
  NEVER_MISTAKES,
  contextOf,
  decideFor,
  optionsOf,
  viewOf,
} from '../testkit.js';

/** Deal `hand` to the dealer, take `draw`, and stop mid-turn. */
function turnFor(hand: string, draw: string, others: (string | undefined)[] = []): GameState {
  const state = stackedGameFrom({ hands: [hand, ...others], draws: draw });
  applyAction(state, 0, { type: 'draw' });
  return state;
}

function discarded(action: { type: string }): TileStr {
  return (action as DiscardAction).tile;
}

function withoutKind(counts: Uint8Array, kind: number): Uint8Array {
  const copy = Uint8Array.from(counts);
  copy[kind]!--;
  return copy;
}

/** Seat 1 declares riichi. Seat 0 is left on turn, holding a scattered hand. */
function riichiOnSeatOne(): GameState {
  const state = stackedGameFrom({
    hands: ['135m2399p4578s67z', '123m456m789m11p22s'],
    draws: '1z9s',
  });
  applyAction(state, 0, { type: 'draw' });
  applyAction(state, 0, { type: 'discard', tile: state.hands[0].drawn! });
  passAll(state);

  applyAction(state, 1, { type: 'draw' });
  const riichi = legalActions(state, 1).find(
    (action) => action.type === 'discard' && action.riichi === true,
  );
  expect(riichi).toBeDefined();
  applyAction(state, 1, riichi!);
  passAll(state);

  for (const seat of [2, 3] as const) {
    applyAction(state, seat, { type: 'draw' });
    applyAction(state, seat, { type: 'auto-discard' });
    passAll(state);
  }
  applyAction(state, 0, { type: 'draw' });
  return state;
}

describe('chooseDiscard', () => {
  it('throws the tile that keeps shanten lowest', () => {
    // 123m456m789m + 11p22p is a shanpon tenpai; the drawn honour is the only tile not in it.
    const state = turnFor('123m456m789m1122p', '5z');
    expect(discarded(decideFor(state, 0))).toBe('5z');
  });

  it('breaks a shanten tie by ukeire', () => {
    const state = turnFor('123m789m1245p339s', '5m');
    const context = contextOf(state, 0);
    const offered = discardOptions(optionsOf(state, 0));
    const candidates = buildCandidates(context, offered, [], knobsFor('normal'));
    const best = Math.min(...candidates.map((candidate) => candidate.shantenAfter));
    const tied = candidates.filter((candidate) => candidate.shantenAfter === best);
    expect(tied.length).toBeGreaterThan(1);

    const chosen = tileStrToKind(discarded(decideFor(state, 0)));
    const tilesFor = (kind: number): number =>
      ukeire(withoutKind(context.counts, kind), context.meldCount, context.visible).tiles;
    for (const candidate of tied) {
      expect(tilesFor(chosen)).toBeGreaterThanOrEqual(tilesFor(candidate.kind));
    }
  });

  it('keeps its dora when the shape is otherwise identical', () => {
    // Indicator 7z makes 5z the dora — the dragons wrap 5z → 6z → 7z → 5z.
    const state = stackedGameFrom({
      hands: ['123m456m789m123p5z'],
      draws: '6z',
      dora: '7z',
    });
    applyAction(state, 0, { type: 'draw' });
    expect(contextOf(state, 0).doraCount).toBe(1);
    expect(discarded(decideFor(state, 0))).toBe('6z');
  });

  it('keeps a kokushi shape together and throws the odd simple', () => {
    const state = turnFor('19m19p19s1234567z', '5s');
    expect(discarded(decideFor(state, 0))).toBe('5s');
  });

  it('returns the only option without evaluating anything', () => {
    const state = turnFor('123m456m789m1122p', '5z');
    const only = discardOptions(optionsOf(state, 0)).slice(0, 1);
    expect(
      chooseDiscard(contextOf(state, 0), only, {
        threats: [],
        knobs: knobsFor('normal'),
        folding: false,
        rng: NEVER_MISTAKES,
      }),
    ).toBe(only[0]);
  });
});

describe('folding', () => {
  it('picks the safest tile it holds', () => {
    const state = riichiOnSeatOne();
    const context = contextOf(state, 0);
    const knobs = knobsFor('normal');
    const threats = threatsIn(viewOf(state, 0), 0);
    expect(threats).toHaveLength(1);

    const offered = discardOptions(optionsOf(state, 0));
    const chosen = chooseDiscard(context, offered, {
      threats,
      knobs,
      folding: true,
      rng: NEVER_MISTAKES,
    });

    const danger = (tile: TileStr): number =>
      dangerOf(tileStrToKind(tile), threats, context.visible, knobs.danger);
    const lowest = Math.min(...offered.map((option) => danger(option.tile)));
    expect(danger(chosen.tile)).toBe(lowest);
  });

  it('is never more dangerous than pushing', () => {
    const state = riichiOnSeatOne();
    const context = contextOf(state, 0);
    const knobs = knobsFor('normal');
    const threats = threatsIn(viewOf(state, 0), 0);
    const offered = discardOptions(optionsOf(state, 0));
    const danger = (tile: TileStr): number =>
      dangerOf(tileStrToKind(tile), threats, context.visible, knobs.danger);

    const pushing = chooseDiscard(context, offered, {
      threats,
      knobs,
      folding: false,
      rng: NEVER_MISTAKES,
    });
    const folding = chooseDiscard(context, offered, {
      threats,
      knobs,
      folding: true,
      rng: NEVER_MISTAKES,
    });
    expect(danger(folding.tile)).toBeLessThanOrEqual(danger(pushing.tile));
  });

  it('keeps the hand as alive as it can among equally safe tiles', () => {
    const state = riichiOnSeatOne();
    const context = contextOf(state, 0);
    const knobs = knobsFor('normal');
    const threats = threatsIn(viewOf(state, 0), 0);
    const offered = discardOptions(optionsOf(state, 0));
    const chosen = chooseDiscard(context, offered, {
      threats,
      knobs,
      folding: true,
      rng: NEVER_MISTAKES,
    });

    const danger = (tile: TileStr): number =>
      dangerOf(tileStrToKind(tile), threats, context.visible, knobs.danger);
    const chosenDanger = danger(chosen.tile);
    const chosenShanten = shanten(
      withoutKind(context.counts, tileStrToKind(chosen.tile)),
      context.meldCount,
    );
    for (const option of offered) {
      if (danger(option.tile) !== chosenDanger) continue;
      const other = shanten(
        withoutKind(context.counts, tileStrToKind(option.tile)),
        context.meldCount,
      );
      expect(chosenShanten).toBeLessThanOrEqual(other);
    }
  });
});

describe('pickWithMistake', () => {
  const candidate = (tile: TileStr): DiscardCandidate => ({
    action: { type: 'discard', tile },
    kind: tileStrToKind(tile),
    isRed: false,
    shantenAfter: 0,
    ukeireTiles: 0,
    danger: 0,
    isValuable: false,
    isolation: 0,
  });
  const ranked: DiscardCandidate[] = [candidate('1m'), candidate('2m')];

  it('takes the best discard when the roll misses', () => {
    expect(pickWithMistake(ranked, BASELINE_KNOBS.normal, NEVER_MISTAKES).action.tile).toBe('1m');
  });

  it('takes the second best when it hits', () => {
    expect(pickWithMistake(ranked, BASELINE_KNOBS.normal, ALWAYS_MISTAKES).action.tile).toBe('2m');
  });

  it('never errs at the top difficulty', () => {
    expect(pickWithMistake(ranked, BASELINE_KNOBS.hard, ALWAYS_MISTAKES).action.tile).toBe('1m');
  });

  it('has nothing to err with when only one discard is offered', () => {
    expect(
      pickWithMistake(ranked.slice(0, 1), BASELINE_KNOBS.easy, ALWAYS_MISTAKES).action.tile,
    ).toBe('1m');
  });
});

describe('improvementCandidates', () => {
  it('skips faces no block could ever use', () => {
    const state = turnFor('123m456m789m1122p', '5z');
    const candidates = improvementCandidates(contextOf(state, 0).counts, 0);
    // 9s is three ranks from anything held, so no run and no pair can want it.
    expect(candidates).not.toContain(tileStrToKind('9s'));
    expect(candidates).toContain(tileStrToKind('3p'));
    expect(candidates).toContain(tileStrToKind('5z'));
  });

  it('scans every terminal and honour when the hand is going for kokushi', () => {
    const state = turnFor('19m19p19s1234567z', '5s');
    const candidates = improvementCandidates(contextOf(state, 0).counts, 0);
    expect(candidates).toContain(tileStrToKind('1m'));
    expect(candidates).toContain(tileStrToKind('7z'));
  });

  it('agrees with a full 34-kind scan', () => {
    // The filter is an optimisation, so the thing that matters is that it changes no answer.
    for (const [hand, draw] of [
      ['123m789m1245p339s', '5m'],
      ['19m19p19s1234567z', '5s'],
      ['1112345678999m', '9m'],
      // Thirteen isolated tiles: nothing is adjacent to anything, and the hand's shanten is
      // decided by kokushi from only seven distinct terminals — the case where a lazier guard on
      // the kokushi scan silently loses ukeire.
      ['147m147p147s1234z', '5z'],
    ] as const) {
      const state = turnFor(hand, draw);
      const context = contextOf(state, 0);
      const fast = ukeire(context.counts, 0, context.visible);

      const current = shanten(context.counts, 0);
      const kinds: number[] = [];
      let tiles = 0;
      for (let kind = 0; kind < 34; kind++) {
        const left = 4 - context.visible[kind]!;
        if (left <= 0) continue;
        context.counts[kind]!++;
        const improved = shanten(context.counts, 0) < current;
        context.counts[kind]!--;
        if (improved) {
          kinds.push(kind);
          tiles += left;
        }
      }
      expect(fast.kinds, `ukeire kinds for ${hand}+${draw}`).toEqual(kinds);
      expect(fast.tiles, `ukeire tiles for ${hand}+${draw}`).toBe(tiles);
    }
  });
});
