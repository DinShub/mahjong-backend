import { describe, expect, it } from 'vitest';

import { STANDARD_RULES } from '@contracts/actions.js';

import { basePoints, points, yakumanBase, yakumanPoints } from './points.js';

const rules = STANDARD_RULES;
const kiriage = { ...STANDARD_RULES, kiriageMangan: true };

/**
 * The published payment table, transcribed from `docs/01-ruleset.md` §12 and asserted against the
 * formula. This is the direction that catches transcription errors: the implementation derives, the
 * test remembers, and a disagreement means one of them is wrong.
 *
 * `[han, fu, ronNonDealer, tsumoNonDealer(fromEach/fromDealer), ronDealer, tsumoDealer(each)]`
 */
const TABLE: readonly [number, number, number, [number, number], number, number][] = [
  // han, fu, non-dealer ron, non-dealer tsumo [each, dealer], dealer ron, dealer tsumo each
  [1, 30, 1000, [300, 500], 1500, 500],
  [1, 40, 1300, [400, 700], 2000, 700],
  [1, 50, 1600, [400, 800], 2400, 800],
  [1, 60, 2000, [500, 1000], 2900, 1000],
  [1, 70, 2300, [600, 1200], 3400, 1200],
  [2, 20, 1300, [400, 700], 2000, 700],
  [2, 25, 1600, [400, 800], 2400, 800],
  [2, 30, 2000, [500, 1000], 2900, 1000],
  [2, 40, 2600, [700, 1300], 3900, 1300],
  [2, 50, 3200, [800, 1600], 4800, 1600],
  [2, 60, 3900, [1000, 2000], 5800, 2000],
  [2, 70, 4500, [1200, 2300], 6800, 2300],
  [2, 110, 7100, [1800, 3600], 10600, 3600],
  [3, 20, 2600, [700, 1300], 3900, 1300],
  [3, 25, 3200, [800, 1600], 4800, 1600],
  [3, 30, 3900, [1000, 2000], 5800, 2000],
  [3, 40, 5200, [1300, 2600], 7700, 2600],
  [3, 50, 6400, [1600, 3200], 9600, 3200],
  [3, 60, 7700, [2000, 3900], 11600, 3900],
  [4, 20, 5200, [1300, 2600], 7700, 2600],
  [4, 25, 6400, [1600, 3200], 9600, 3200],
  [4, 30, 7700, [2000, 3900], 11600, 3900],
  // 4 han 40 fu computes to 2560 base, which the mangan cap pulls back to 2000.
  [4, 40, 8000, [2000, 4000], 12000, 4000],
  [5, 30, 8000, [2000, 4000], 12000, 4000],
  [6, 30, 12000, [3000, 6000], 18000, 6000],
  [7, 30, 12000, [3000, 6000], 18000, 6000],
  [8, 30, 16000, [4000, 8000], 24000, 8000],
  [10, 30, 16000, [4000, 8000], 24000, 8000],
  [11, 30, 24000, [6000, 12000], 36000, 12000],
  [12, 30, 24000, [6000, 12000], 36000, 12000],
  [13, 30, 32000, [8000, 16000], 48000, 16000],
  [26, 30, 32000, [8000, 16000], 48000, 16000],
];

describe('the published han/fu payment table', () => {
  for (const [
    han,
    fu,
    ronNonDealer,
    [tsumoEach, tsumoDealer],
    ronDealer,
    tsumoDealerEach,
  ] of TABLE) {
    it(`${String(han)} han ${String(fu)} fu`, () => {
      expect(points(han, fu, false, false, rules).fromDiscarder).toBe(ronNonDealer);
      expect(points(han, fu, true, false, rules).fromDiscarder).toBe(ronDealer);

      const nonDealerTsumo = points(han, fu, false, true, rules);
      expect(nonDealerTsumo.fromEach).toBe(tsumoEach);
      expect(nonDealerTsumo.fromDealer).toBe(tsumoDealer);
      expect(nonDealerTsumo.total).toBe(tsumoEach * 2 + tsumoDealer);

      const dealerTsumo = points(han, fu, true, true, rules);
      expect(dealerTsumo.fromEach).toBe(tsumoDealerEach);
      expect(dealerTsumo.total).toBe(tsumoDealerEach * 3);
    });
  }
});

describe('basePoints', () => {
  it('caps the formula at mangan', () => {
    expect(basePoints(4, 30, rules)).toEqual({ base: 1920, limitName: null });
    expect(basePoints(4, 40, rules)).toEqual({ base: 2000, limitName: 'mangan' });
    expect(basePoints(3, 60, rules)).toEqual({ base: 1920, limitName: null });
    expect(basePoints(3, 70, rules)).toEqual({ base: 2000, limitName: 'mangan' });
  });

  it('names each limit', () => {
    expect(basePoints(5, 30, rules).limitName).toBe('mangan');
    expect(basePoints(6, 30, rules).limitName).toBe('haneman');
    expect(basePoints(7, 30, rules).limitName).toBe('haneman');
    expect(basePoints(8, 30, rules).limitName).toBe('baiman');
    expect(basePoints(10, 30, rules).limitName).toBe('baiman');
    expect(basePoints(11, 30, rules).limitName).toBe('sanbaiman');
    expect(basePoints(12, 30, rules).limitName).toBe('sanbaiman');
    expect(basePoints(13, 30, rules).limitName).toBe('kazoe_yakuman');
    expect(basePoints(40, 30, rules).limitName).toBe('kazoe_yakuman');
  });

  it('falls back to sanbaiman when kazoe yakuman is disabled', () => {
    const noKazoe = { ...rules, kazoeYakuman: false };
    expect(basePoints(13, 30, noKazoe)).toEqual({ base: 6000, limitName: 'sanbaiman' });
  });

  it('leaves 4/30 and 3/60 alone unless kiriage mangan is on', () => {
    expect(points(4, 30, false, false, rules).fromDiscarder).toBe(7700);
    expect(points(4, 30, false, false, kiriage).fromDiscarder).toBe(8000);
    expect(points(3, 60, false, false, kiriage).fromDiscarder).toBe(8000);
    expect(points(3, 50, false, false, kiriage).fromDiscarder).toBe(6400);
  });

  it('rejects a hand with no han', () => {
    expect(() => basePoints(0, 30, rules)).toThrow(RangeError);
  });
});

describe('yakuman payments', () => {
  it('is 8000 base per distinct yakuman', () => {
    expect(yakumanBase(1)).toBe(8000);
    expect(yakumanBase(2)).toBe(16000);
    expect(() => yakumanBase(0)).toThrow(RangeError);
  });

  it('pays 32000 / 48000 for a single yakuman', () => {
    expect(yakumanPoints(1, false, false).fromDiscarder).toBe(32000);
    expect(yakumanPoints(1, true, false).fromDiscarder).toBe(48000);
    expect(yakumanPoints(1, false, true)).toMatchObject({ fromEach: 8000, fromDealer: 16000 });
    expect(yakumanPoints(1, true, true).fromEach).toBe(16000);
  });

  it('doubles for two distinct yakuman', () => {
    expect(yakumanPoints(2, false, false).fromDiscarder).toBe(64000);
    expect(yakumanPoints(2, true, true).total).toBe(96000);
  });
});

describe('rounding', () => {
  it('rounds each payment up to 100 independently', () => {
    // 1 han 30 fu tsumo: base 240 → 240 from each (→300) and 480 from the dealer (→500).
    const p = points(1, 30, false, true, rules);
    expect(p.fromEach).toBe(300);
    expect(p.fromDealer).toBe(500);
    expect(p.total).toBe(1100);
  });
});
