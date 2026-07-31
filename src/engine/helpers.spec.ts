import { describe, expect, it } from 'vitest';

import { RED_TILE_IDS, tileIdToStr } from '@contracts/tiles.js';

import { legalActions } from './legal.js';
import { isKanMeld, isOpenMeld, meldKind, meldToWire } from './meld.js';
import { parseHand } from './notation.js';
import { disclosedTiles } from '@contracts/project.js';
import {
  cloneCounts,
  countsEqual,
  countsOfKinds,
  countsToKinds,
  emptyCounts,
  presentKinds,
  toCounts,
} from './parse/counts.js';
import { decompose } from './parse/decompose.js';
import { isDealerWin, readingsOf } from './score/context.js';
import { canWin } from './score/score.js';
import {
  InvariantError,
  allTilesOf,
  assertInvariants,
  concealedCounts,
  concealedKinds,
  expectedConcealedCount,
  isDealer,
  nextSeat,
  seatToLeftOf,
  seatWindOf,
  wallRemaining,
} from './state.js';
import { ctxFor, newGame, parseWin, runHand, tiles } from './testkit.js';
import {
  copiesOf,
  countDora,
  countRedFives,
  redCopyOf,
  resolveTileStr,
  sortTiles,
} from './tiles.js';

describe('tile helpers', () => {
  it('lists the four copies of a kind', () => {
    expect(copiesOf(0)).toEqual([0, 1, 2, 3]);
    expect(copiesOf(33)).toEqual([132, 133, 134, 135]);
  });

  it('sorts without mutating', () => {
    const input = [5, 1, 3];
    expect(sortTiles(input)).toEqual([1, 3, 5]);
    expect(input).toEqual([5, 1, 3]);
  });

  it('names the red copy of the fives and nothing else', () => {
    expect(redCopyOf(4)).toBe(16);
    expect(redCopyOf(13)).toBe(52);
    expect(redCopyOf(22)).toBe(88);
    expect(redCopyOf(0)).toBeNull();
  });

  it('counts red fives and dora separately', () => {
    const hand = tiles('0m5m5p');
    expect(countRedFives(hand)).toBe(1);
    // A 4m indicator points at 5m; both 5m in hand count, red or not.
    expect(countDora(hand, tiles('4m'))).toBe(2);
    expect(countDora(hand, [])).toBe(0);
  });

  describe('resolveTileStr', () => {
    const pool = [...RED_TILE_IDS, 17, 18];

    it('gives the red instance for 0m and an ordinary one for 5m', () => {
      expect(resolveTileStr('0m', pool)).toBe(16);
      expect(resolveTileStr('5m', pool)).toBe(17);
    });

    it('falls back to the red copy only when it is the last one', () => {
      expect(resolveTileStr('5m', [16])).toBe(16);
    });

    it('returns null when the pool holds none', () => {
      expect(resolveTileStr('7z', pool)).toBeNull();
      expect(resolveTileStr('0p', [17, 18])).toBeNull();
    });
  });
});

describe('TileCounts helpers', () => {
  it('round-trips a hand through counts', () => {
    const hand = tiles('123m99p');
    const counts = toCounts(hand);
    expect(countsToKinds(counts)).toEqual([0, 1, 2, 17, 17]);
    expect(presentKinds(counts)).toEqual([0, 1, 2, 17]);
  });

  it('clones and compares', () => {
    const a = countsOfKinds([0, 0, 5]);
    const b = cloneCounts(a);
    expect(countsEqual(a, b)).toBe(true);
    b[0]!++;
    expect(countsEqual(a, b)).toBe(false);
    expect(countsEqual(a, emptyCounts())).toBe(false);
  });
});

describe('meld helpers', () => {
  const chi = parseHand('[456p]').melds[0]!;
  const ankan = parseHand('<2222z>').melds[0]!;
  const pon = parseHand('[333m]').melds[0]!;

  it('classifies kans and openness', () => {
    expect(isKanMeld(chi)).toBe(false);
    expect(isKanMeld(ankan)).toBe(true);
    expect(isOpenMeld(ankan)).toBe(false);
    expect(isOpenMeld(pon)).toBe(true);
  });

  it('names the set by its lowest tile for a chi and its repeated tile otherwise', () => {
    expect(meldKind(chi)).toBe(12);
    expect(meldKind(pon)).toBe(2);
    expect(meldKind(ankan)).toBe(28);
  });

  it('converts to the wire form', () => {
    expect(meldToWire(ankan)).toEqual({
      type: 'ankan',
      tiles: ['2z', '2z', '2z', '2z'],
      calledTile: null,
      from: null,
      calledIndex: null,
    });
    const wire = meldToWire(chi);
    expect(wire.tiles).toEqual(['4p', '5p', '6p']);
    expect(wire.calledTile).toBe('4p');
  });
});

describe('canWin', () => {
  it('agrees with scoreWin about what is a legal win', () => {
    const pinfu = parseWin('45m123p789p123s99s +3m');
    expect(canWin(pinfu.hand, ctxFor(pinfu.winningTile))).toBe(true);

    const yakuless = parseWin('35m123p789p123s99s +4m');
    expect(canWin(yakuless.hand, ctxFor(yakuless.winningTile))).toBe(false);
  });
});

describe('state helpers', () => {
  const state = newGame('helpers');

  it('reads seats and winds off the dealer', () => {
    expect(nextSeat(3)).toBe(0);
    expect(seatToLeftOf(0)).toBe(1);
    expect(isDealer(state, state.dealerSeat)).toBe(true);
    expect(seatWindOf(state, state.dealerSeat)).toBe(0);
    expect(seatWindOf(state, nextSeat(state.dealerSeat))).toBe(1);
  });

  it('reports hand sizes and wall depth', () => {
    const hand = state.hands[0];
    expect(expectedConcealedCount(hand, false)).toBe(13);
    expect(expectedConcealedCount(hand, true)).toBe(14);
    expect(wallRemaining(state)).toBe(70);
    expect(concealedKinds(hand)).toHaveLength(13);
    expect(concealedCounts(hand).reduce((a, b) => a + b, 0)).toBe(13);
    expect(allTilesOf(hand)).toHaveLength(13);
  });
});

describe('the invariants', () => {
  it('pass on a freshly dealt game and on a finished hand', () => {
    const state = newGame('invariants');
    expect(() => assertInvariants(state)).not.toThrow();
    runHand(state);
    expect(() => assertInvariants(state)).not.toThrow();
  });

  it('catch a tile in two places', () => {
    const state = newGame('invariants');
    state.hands[1].concealed[0] = state.hands[0].concealed[0]!;
    expect(() => assertInvariants(state)).toThrow(InvariantError);
  });

  it('catch a hand of the wrong size', () => {
    const state = newGame('invariants');
    state.hands[0].concealed.pop();
    expect(() => assertInvariants(state)).toThrow(InvariantError);
  });

  it('catch a drawn tile the hand does not hold', () => {
    const state = newGame('invariants');
    state.hands[0].drawn = state.hands[1].concealed[0]!;
    expect(() => assertInvariants(state)).toThrow(InvariantError);
  });

  it('catch a menzen flag that disagrees with the melds', () => {
    const state = newGame('invariants');
    state.hands[0].isMenzen = false;
    expect(() => assertInvariants(state)).toThrow(InvariantError);
  });

  it('catch points appearing out of nowhere', () => {
    const state = newGame('invariants');
    state.scores[0] += 100;
    expect(() => assertInvariants(state)).toThrow(InvariantError);
  });

  it('catch a tile held before it was drawn', () => {
    const state = newGame('invariants');
    // Swap in a tile from the far end of the wall, which nobody has reached.
    state.hands[0].concealed[0] = state.wall.tiles[100]!;
    expect(() => assertInvariants(state)).toThrow(InvariantError);
  });
});

describe('disclosedTiles', () => {
  it('reports the tiles of a call and of a revealed hand', () => {
    expect(
      disclosedTiles({
        t: 'call',
        seat: 1,
        from: 0,
        meld: meldToWire(parseHand('[456p]').melds[0]!),
      }),
    ).toEqual(['4p', '5p', '6p']);

    expect(
      disclosedTiles({
        t: 'ryuukyoku',
        reason: 'exhaustive',
        tenpai: [true, false, false, false],
        hands: [['1m', '2m'], null, null, null],
        scores: [],
        scoreDeltas: [],
      }),
    ).toEqual(['1m', '2m']);
  });

  it('reports a winner’s hand, melds, winning tile and ura', () => {
    const disclosed = disclosedTiles({
      t: 'agari',
      winners: [
        {
          seat: 0,
          from: 1,
          hand: ['1m'],
          melds: [meldToWire(parseHand('[333m]').melds[0]!)],
          winningTile: '2m',
          yaku: [],
          yakuman: [],
          dora: 0,
          uraDora: 0,
          redDora: 0,
          han: 1,
          fu: 30,
          points: 1000,
          scoreDeltas: [],
          limitName: null,
        },
      ],
      scores: [],
      scoreDeltas: [],
      uraIndicators: ['7z'],
    });
    expect(disclosed).toEqual(['1m', '3m', '3m', '3m', '2m', '7z']);
  });

  it('reports nothing for a hand-start with no visible hands', () => {
    expect(
      disclosedTiles({
        t: 'hand-start',
        handIndex: 0,
        round: 0,
        kyoku: 1,
        honba: 0,
        riichiSticks: 0,
        dealer: 0,
        scores: [],
        hands: [null, null, null, null],
        doraIndicator: '5m',
      }),
    ).toEqual(['5m']);
  });
});

describe('scoring context helpers', () => {
  it('knows the dealer by their seat wind', () => {
    expect(isDealerWin(ctxFor(0, { seatWind: 0 }))).toBe(true);
    expect(isDealerWin(ctxFor(0, { seatWind: 2 }))).toBe(false);
  });

  it('never treats a declared kan as the block the winning tile completed', () => {
    // A kan is always declared before the win, so no reading can hang the wait on one.
    const parsed = parseWin('23m456m789m11z <2222z> +1m');
    const [decomposition] = decompose(toCounts(parsed.hand.concealed), parsed.melds);
    const readings = readingsOf(decomposition!, parsed.winningTile >> 2);
    expect(readings.every((reading) => reading.waitType !== 'shanpon')).toBe(true);
    expect(readings.map((reading) => reading.waitType)).toEqual(['ryanmen']);
  });
});

describe('phases with nothing to do', () => {
  it('offer no actions at all', () => {
    const state = newGame('phases');
    for (const phase of ['waiting', 'hand-start', 'hand-end', 'game-end'] as const) {
      state.phase = phase;
      expect(legalActions(state, 0)).toEqual([]);
    }
  });
});

describe('notation round-trips', () => {
  it('renders every parsed tile back to the string it came from', () => {
    const source = '123m456p789s1234567z0m0p0s';
    const parsed = parseHand(source);
    const rendered = parsed.sequence.map(tileIdToStr).join('');
    expect(rendered).toBe('1m2m3m4p5p6p7s8s9s1z2z3z4z5z6z7z0m0p0s');
  });
});
