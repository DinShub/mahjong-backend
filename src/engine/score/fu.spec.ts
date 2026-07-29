import { describe, expect, it } from 'vitest';

import { KIND_EAST, kindOfSuitRank } from '@contracts/tiles.js';

import { ctxFor, parseWin, scoreOk } from '../testkit.js';
import { toCounts } from '../parse/counts.js';
import { decompose } from '../parse/decompose.js';
import type { Block } from '../parse/decompose.js';
import { fuBreakdown, setFu, waitFu } from './fu.js';
import { readingsOf } from './context.js';
import type { Reading, WaitType } from './context.js';

const riichi = { riichi: 'riichi' } as const;

function block(type: Block['type'], kind: number): Block {
  return { type, kind, fromMeld: false, open: false };
}

const SIMPLE = kindOfSuitRank('m', 3);
const TERMINAL = kindOfSuitRank('m', 1);
const HONOR = KIND_EAST;

describe('the fu table for sets', () => {
  it('values triplets by simple/yaochuu and open/closed', () => {
    expect(setFu(block('koutsu', SIMPLE), false)).toBe(2);
    expect(setFu(block('koutsu', SIMPLE), true)).toBe(4);
    expect(setFu(block('koutsu', TERMINAL), false)).toBe(4);
    expect(setFu(block('koutsu', TERMINAL), true)).toBe(8);
    expect(setFu(block('koutsu', HONOR), false)).toBe(4);
    expect(setFu(block('koutsu', HONOR), true)).toBe(8);
  });

  it('values kans at four times the triplet', () => {
    expect(setFu(block('kantsu', SIMPLE), false)).toBe(8);
    expect(setFu(block('kantsu', SIMPLE), true)).toBe(16);
    expect(setFu(block('kantsu', TERMINAL), false)).toBe(16);
    expect(setFu(block('kantsu', TERMINAL), true)).toBe(32);
    expect(setFu(block('kantsu', HONOR), true)).toBe(32);
  });

  it('gives sequences and pairs nothing', () => {
    expect(setFu(block('shuntsu', SIMPLE), true)).toBe(0);
    expect(setFu(block('pair', HONOR), true)).toBe(0);
  });
});

describe('the fu table for waits', () => {
  const reading = (waitType: WaitType): Reading => ({ waitType }) as Reading;

  it('pays 2 for the one-sided waits only', () => {
    expect(waitFu(reading('kanchan'))).toBe(2);
    expect(waitFu(reading('penchan'))).toBe(2);
    expect(waitFu(reading('tanki'))).toBe(2);
    expect(waitFu(reading('ryanmen'))).toBe(0);
    expect(waitFu(reading('shanpon'))).toBe(0);
  });
});

describe('fu of a whole hand', () => {
  it('is 30 for a closed pinfu ron', () => {
    // 20 base + 10 menzen ron, nothing else by construction.
    expect(scoreOk('234m567m234p56p22s +7p').fu).toBe(30);
  });

  it('is exactly 20 for a pinfu tsumo', () => {
    // The tsumo bonus is suppressed; this is the only 20 fu hand there is.
    expect(scoreOk('234m567m234p56p22s +7p', { isTsumo: true }).fu).toBe(20);
  });

  it('is 30 for an open hand that computes to 20 — kuipinfu', () => {
    expect(scoreOk('234m567m56p22s [678s] +7p').fu).toBe(30);
  });

  it('is a flat 25 for chiitoitsu, tsumo or ron', () => {
    expect(scoreOk('1133m5577p99s11z2z +2z').fu).toBe(25);
    expect(scoreOk('1133m5577p99s11z2z +2z', { isTsumo: true }).fu).toBe(25);
  });

  it('adds a closed triplet and a tanki wait', () => {
    // 20 + 10 menzen ron + 4 closed simple triplet + 2 tanki = 36 → 40.
    expect(scoreOk('222m456m678m234p2s +2s').fu).toBe(40);
  });

  it('swaps the menzen ron bonus for the tsumo bonus', () => {
    // 20 + 2 tsumo + 4 closed triplet + 2 tanki = 28 → 30.
    expect(scoreOk('222m456m678m234p2s +2s', { isTsumo: true }).fu).toBe(30);
  });

  it('doubles a terminal triplet', () => {
    // 20 + 10 + 8 closed terminal triplet + 2 tanki = 40.
    expect(scoreOk('111m456m678m234p2s +2s', riichi).fu).toBe(40);
  });

  it('counts an ankan as a closed kan and keeps the hand menzen', () => {
    // 20 + 10 menzen ron + 32 honor ankan + 2 tanki = 64 → 70.
    expect(scoreOk('456m678m234p2s <1111z> +2s', riichi).fu).toBe(70);
  });

  it('counts a daiminkan as an open kan and opens the hand', () => {
    // 20 + 0 (no menzen bonus) + 16 honor minkan + 2 tanki = 38 → 40.
    expect(scoreOk('456m678m234p2s [1111z] +2s').fu).toBe(40);
  });

  it('separates open and closed kans of simples', () => {
    // 20 + 10 + 16 ankan + 2 = 48 → 50, against 20 + 0 + 8 minkan + 2 = 30.
    expect(scoreOk('456m678m234p2s <3333m> +2s').fu).toBe(50);
    expect(scoreOk('456m678m234p2s [3333m] +2s').fu).toBe(30);
  });

  it('adds 2 for a value pair', () => {
    // Seat wind pair, ryanmen wait: 20 + 10 + 2 = 32 → 40.
    expect(scoreOk('234m567m234p56p22z +7p', { ...riichi, seatWind: 1 }).fu).toBe(40);
  });

  it('gives a double wind pair 4, not 2', () => {
    // The same East pair, worth 2 as a plain round wind and 4 when it is the seat wind as well.
    // 20 + 10 + 8 terminal triplet + 2 = 40; at +4 it is 42 → 50. Confirmed against the corpus,
    // which has a South-4 hand Tenhou scores 40 fu that is unreachable at +2 (`test/corpus/`).
    const east = '111m234m567m56p11z +7p';
    expect(scoreOk(east, { ...riichi, seatWind: 1, roundWind: 0 }).fu).toBe(40);
    expect(scoreOk(east, { ...riichi, seatWind: 0, roundWind: 0 }).fu).toBe(50);
  });

  it('adds 2 for a kanchan and a penchan', () => {
    expect(scoreOk('234m567m234p57p22s +6p').fu).toBe(40);
    expect(scoreOk('234m567m234p12p22s +3p', riichi).fu).toBe(40);
  });
});

describe('a triplet completed by ron counts as open', () => {
  it('costs the hand the closed-triplet fu', () => {
    // Shanpon on 2s. By ron the triplet is open: 20 + 10 + 2 + 0 = 32 → 40.
    expect(scoreOk('456m678m234p22p22s +2s').fu).toBe(40);
    // By tsumo it is concealed: 20 + 2 tsumo + 4 + 0 = 26 → 30.
    expect(scoreOk('456m678m234p22p22s +2s', { isTsumo: true }).fu).toBe(30);
  });
});

describe('forms that do not use the table', () => {
  it('reports the base for a kokushi, which is scored from its yakuman value', () => {
    const result = scoreOk('19m19p19s1234567z +1m');
    expect(result.limitName).toBe('yakuman');
    expect(result.fu).toBe(0);

    const parsed = parseWin('19m19p19s1234567z +1m');
    const [reading] = readingsOf(
      decompose(toCounts(parsed.hand.concealed), [])[0]!,
      parsed.winningTile >> 2,
    );
    expect(reading?.waitType).toBe('tanki');
    expect(
      fuBreakdown({
        reading: reading!,
        ctx: ctxFor(parsed.winningTile),
        isMenzen: true,
        isPinfu: false,
      }),
    ).toMatchObject({ fu: 20, raw: 20 });
  });
});

describe('best decomposition', () => {
  it('takes the reading with the highest payout, not the highest han', () => {
    // 112233m 445566p 77s reads as ryanpeikou (3 han 40 fu, 5200) or chiitoitsu
    // (2 han 25 fu, 1600). The scorer must take the money.
    const result = scoreOk('112233m445566p7s +7s');
    expect(result.yaku.map((y) => y.name)).toContain('ryanpeikou');
    expect(result.fu).toBe(40);
    expect(result.payments.fromDiscarder).toBe(5200);
  });

  it('prefers suuankou to toitoi plus sanankou when both readings exist', () => {
    const result = scoreOk('111m333p555s22z77z +2z', { seatWind: 1, isTsumo: true });
    expect(result.yakuman).toEqual(['suuankou']);
  });
});
