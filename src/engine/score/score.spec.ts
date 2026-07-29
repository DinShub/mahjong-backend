import { describe, expect, it } from 'vitest';

import type { Seat } from '@contracts/actions.js';

import { scoreOk } from '../testkit.js';
import { settleAgari } from './score.js';
import type { ScoreResult, WinnerEntry } from './score.js';

/** tanyao + pinfu, 2 han 30 fu closed ron / 3 han 20 fu closed tsumo. */
const HAND = '234m567m234p56p22s +7p';

function ron(seatWind: 0 | 1 = 1): ScoreResult {
  return scoreOk(HAND, { seatWind });
}

function tsumo(seatWind: 0 | 1 = 1): ScoreResult {
  return scoreOk(HAND, { seatWind, isTsumo: true });
}

function settle(
  winners: WinnerEntry[],
  opts: { dealerSeat?: Seat; honba?: number; riichiSticks?: number } = {},
) {
  return settleAgari({
    winners,
    dealerSeat: opts.dealerSeat ?? 0,
    honba: opts.honba ?? 0,
    riichiSticks: opts.riichiSticks ?? 0,
  });
}

describe('the hand this suite settles', () => {
  it('is 2 han 30 fu by ron and 3 han 20 fu by tsumo', () => {
    expect(ron()).toMatchObject({ han: 2, fu: 30 });
    expect(ron().payments.fromDiscarder).toBe(2000);
    expect(tsumo()).toMatchObject({ han: 3, fu: 20 });
    expect(tsumo().payments).toMatchObject({ fromEach: 700, fromDealer: 1300, total: 2700 });
  });
});

describe('settleAgari — tsumo', () => {
  it('takes the dealer’s share from the dealer', () => {
    const { transfers, scoreDeltas } = settle([{ seat: 1, from: 1, result: tsumo() }]);
    expect(transfers).toEqual([-1300, 2700, -700, -700]);
    expect(scoreDeltas).toEqual(transfers);
  });

  it('takes an equal share from everyone when the dealer wins', () => {
    // Dealer tsumo of the same hand: 3 han 20 fu → base × 2 = 1300 from each.
    const dealerResult = tsumo(0);
    const { transfers } = settle([{ seat: 0, from: 0, result: dealerResult }], { dealerSeat: 0 });
    expect(transfers).toEqual([3900, -1300, -1300, -1300]);
  });

  it('adds 100 per honba from each player', () => {
    const { transfers } = settle([{ seat: 1, from: 1, result: tsumo() }], { honba: 2 });
    expect(transfers).toEqual([-1500, 3300, -900, -900]);
  });
});

describe('settleAgari — ron', () => {
  it('takes everything from the discarder', () => {
    const { transfers } = settle([{ seat: 1, from: 3, result: ron() }]);
    expect(transfers).toEqual([0, 2000, 0, -2000]);
  });

  it('adds 300 per honba from the discarder', () => {
    const { transfers } = settle([{ seat: 1, from: 3, result: ron() }], { honba: 3 });
    expect(transfers).toEqual([0, 2900, 0, -2900]);
  });
});

describe('riichi sticks', () => {
  it('go to the winner and are reported apart from the transfers', () => {
    const settled = settle([{ seat: 1, from: 3, result: ron() }], { riichiSticks: 2 });
    expect(settled.transfers).toEqual([0, 2000, 0, -2000]);
    expect(settled.sticksAwarded).toEqual([0, 2000, 0, 0]);
    expect(settled.scoreDeltas).toEqual([0, 4000, 0, -2000]);
    expect(settled.winnerTotals).toEqual([4000]);
  });
});

describe('double ron', () => {
  const winners = (): WinnerEntry[] => [
    { seat: 2, from: 0, result: ron() },
    { seat: 1, from: 0, result: ron() },
  ];

  it('pays both winners in full', () => {
    const { transfers } = settle(winners());
    expect(transfers).toEqual([-4000, 2000, 2000, 0]);
  });

  it('head-bumps the honba and the sticks to the winner nearest the discarder', () => {
    // Discarder is seat 0; seat 1 is one place counter-clockwise, seat 2 is two.
    const settled = settle(winners(), { honba: 2, riichiSticks: 3 });
    expect(settled.transfers).toEqual([-4600, 2600, 2000, 0]);
    expect(settled.sticksAwarded).toEqual([0, 3000, 0, 0]);
    expect(settled.scoreDeltas).toEqual([-4600, 5600, 2000, 0]);
  });

  it('picks the head bump by turn order, not by list order', () => {
    const settled = settle(
      [
        { seat: 0, from: 2, result: ron(0) },
        { seat: 3, from: 2, result: ron() },
      ],
      { honba: 1, riichiSticks: 1 },
    );
    // Seat 3 is one place from the discarder, seat 0 is two.
    expect(settled.sticksAwarded[3]).toBe(1000);
    expect(settled.sticksAwarded[0]).toBe(0);
  });
});

describe('sekinin barai', () => {
  const daisangen = (): ScoreResult => scoreOk('555z666z777z234m1p +1p', { seatWind: 1 });

  it('makes the liable player pay the whole hand on tsumo', () => {
    const result = scoreOk('555z666z777z234m1p +1p', { seatWind: 1, isTsumo: true });
    const { transfers } = settle([
      { seat: 2, from: 2, result, liability: { seat: 0, reason: 'daisangen' } },
    ]);
    expect(transfers).toEqual([-32000, 0, 32000, 0]);
  });

  it('splits a ron half and half with the discarder', () => {
    const { transfers } = settle([
      { seat: 2, from: 3, result: daisangen(), liability: { seat: 0, reason: 'daisangen' } },
    ]);
    expect(transfers).toEqual([-16000, 0, 32000, -16000]);
  });

  it('makes the liable player pay it all when they are also the discarder', () => {
    const { transfers } = settle([
      { seat: 2, from: 0, result: daisangen(), liability: { seat: 0, reason: 'daisangen' } },
    ]);
    expect(transfers).toEqual([-32000, 0, 32000, 0]);
  });

  it('makes a liable player pay the whole hand on tsumo', () => {
    const result = tsumo();
    const { transfers } = settle([
      { seat: 1, from: 1, result, liability: { seat: 3, reason: 'daisangen' } },
    ]);
    expect(transfers).toEqual([0, 2700, 0, -2700]);
  });
});

describe('conservation', () => {
  const cases: { name: string; winners: WinnerEntry[]; honba: number; sticks: number }[] = [
    { name: 'tsumo', winners: [{ seat: 1, from: 1, result: tsumo() }], honba: 0, sticks: 0 },
    { name: 'ron', winners: [{ seat: 2, from: 0, result: ron() }], honba: 5, sticks: 4 },
    {
      name: 'double ron',
      winners: [
        { seat: 1, from: 0, result: ron() },
        { seat: 3, from: 0, result: ron() },
      ],
      honba: 3,
      sticks: 2,
    },
    {
      name: 'pao tsumo',
      winners: [
        {
          seat: 1,
          from: 1,
          result: tsumo(),
          liability: { seat: 2, reason: 'daisangen' as const },
        },
      ],
      honba: 2,
      sticks: 1,
    },
  ];

  for (const { name, winners, honba, sticks } of cases) {
    it(`moves points between seats without creating any — ${name}`, () => {
      const settled = settle(winners, { honba, riichiSticks: sticks });
      expect(settled.transfers.reduce((a, b) => a + b, 0)).toBe(0);
      // The sticks were paid out of players' scores when riichi was declared, so they enter the
      // deltas as a one-way award; the table's stick count drops to zero at the same moment.
      expect(settled.scoreDeltas.reduce((a, b) => a + b, 0)).toBe(sticks * 1000);
    });
  }

  it('rejects a settlement with no winner', () => {
    expect(() => settle([])).toThrow(RangeError);
  });
});
