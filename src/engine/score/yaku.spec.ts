import { describe, expect, it } from 'vitest';

import { tileStrToCanonicalId } from '@contracts/tiles.js';
import type { TileStr } from '@contracts/tiles.js';

import { score, scoreOk, yakuIds } from '../testkit.js';
import { YAKU_EXCLUSIONS, YAKU_HAN } from './yaku.js';

const ind = (str: TileStr): number => tileStrToCanonicalId(str);

/** Riichi, to give an otherwise yakuless negative fixture something to score. */
const riichi = { riichi: 'riichi' } as const;

/** Assert the exact yaku list, so an accidental extra yaku fails as loudly as a missing one. */
function expectYaku(notation: string, overrides: object, expected: string[]): void {
  const result = scoreOk(notation, overrides);
  expect(yakuIds(result).sort()).toEqual([...expected].sort());
}

describe('1-han yaku', () => {
  it('riichi, ippatsu and menzen tsumo', () => {
    expectYaku('234m567m234p56p22s +7p', { riichi: 'riichi', ippatsu: true, isTsumo: true }, [
      'riichi',
      'ippatsu',
      'menzen_tsumo',
      'pinfu',
      'tanyao',
    ]);
  });

  it('does not give menzen tsumo to an open hand', () => {
    const result = scoreOk('234m22s56p [234p] [678s] +7p', { isTsumo: true });
    expect(yakuIds(result)).toContain('tanyao');
    expect(yakuIds(result)).not.toContain('menzen_tsumo');
  });

  it('does not give ippatsu without riichi', () => {
    const result = scoreOk('234m567m234p56p22s +7p', { ippatsu: true, isTsumo: true });
    expect(yakuIds(result)).not.toContain('ippatsu');
  });

  describe('pinfu', () => {
    it('needs four runs, a valueless pair and a ryanmen wait', () => {
      expect(yakuIds(scoreOk('234m567m234p56p22s +7p'))).toContain('pinfu');
    });

    it('is refused on a kanchan wait', () => {
      expect(yakuIds(scoreOk('234m567m234p57p22s +6p'))).not.toContain('pinfu');
    });

    it('is refused on a penchan wait', () => {
      expect(yakuIds(scoreOk('234m567m234p12p22s +3p', riichi))).not.toContain('pinfu');
    });

    it('is refused on a tanki wait', () => {
      expect(yakuIds(scoreOk('234m567m234p567p2s +2s'))).not.toContain('pinfu');
    });

    it('is refused with a yakuhai pair', () => {
      expect(yakuIds(scoreOk('234m567m234p56p55z +7p', riichi))).not.toContain('pinfu');
    });

    it('allows a pair of the wind nobody holds', () => {
      // North pair in an East round for a South seat: worth no fu, so pinfu stands.
      expect(yakuIds(scoreOk('234m567m234p56p44z +7p', { seatWind: 1, roundWind: 0 }))).toContain(
        'pinfu',
      );
    });

    it('is refused to an open hand', () => {
      expect(yakuIds(scoreOk('234m567m56p22s [234p] +7p'))).not.toContain('pinfu');
    });
  });

  describe('tanyao', () => {
    it('accepts a hand of simples', () => {
      expectYaku('234m567m234p56p22s +7p', {}, ['tanyao', 'pinfu']);
    });

    it('is refused with a terminal', () => {
      expect(yakuIds(scoreOk('123m567m234p56p22s +7p'))).not.toContain('tanyao');
    });

    it('is refused with an honor', () => {
      expect(yakuIds(scoreOk('234m567m234p56p22z +7p', riichi))).not.toContain('tanyao');
    });

    it('is available to an open hand while kuitan is on', () => {
      expect(yakuIds(scoreOk('234m567m56p22s [678p] +7p'))).toContain('tanyao');
    });
  });

  describe('yakuhai', () => {
    it('counts each dragon triplet', () => {
      expect(yakuIds(scoreOk('234m567m234p11p55z +5z'))).toContain('yakuhai_haku');
      expect(yakuIds(scoreOk('234m567m234p11p66z +6z'))).toContain('yakuhai_hatsu');
      expect(yakuIds(scoreOk('234m567m234p11p77z +7z'))).toContain('yakuhai_chun');
    });

    it('counts the seat and round winds separately', () => {
      const seatOnly = scoreOk('234m567m234p55p22z +2z', { seatWind: 1, roundWind: 0 });
      expect(yakuIds(seatOnly)).toContain('yakuhai_seat_wind');
      expect(yakuIds(seatOnly)).not.toContain('yakuhai_round_wind');

      const roundOnly = scoreOk('234m567m234p55p11z +1z', { seatWind: 1, roundWind: 0 });
      expect(yakuIds(roundOnly)).toContain('yakuhai_round_wind');
      expect(yakuIds(roundOnly)).not.toContain('yakuhai_seat_wind');
    });

    it('gives a double wind two han', () => {
      const result = scoreOk('234m567m234p55p11z +1z', { seatWind: 0, roundWind: 0 });
      const windHan = result.yaku
        .filter((y) => y.name.startsWith('yakuhai_'))
        .reduce((sum, y) => sum + y.han, 0);
      expect(windHan).toBe(2);
    });

    it('does not award a wind pair', () => {
      expect(
        yakuIds(scoreOk('234m567m234p56p11z +7p', { seatWind: 0, riichi: 'riichi' })),
      ).not.toContain('yakuhai_seat_wind');
    });
  });

  it('iipeikou needs two identical closed runs', () => {
    expect(yakuIds(scoreOk('112233m456p78p11z +6p', { seatWind: 1, roundWind: 1 }))).toContain(
      'iipeikou',
    );
    expect(yakuIds(scoreOk('123m234m456p78p11z +6p', riichi))).not.toContain('iipeikou');
    // An open hand cannot have it at all, even with two identical runs in plain sight.
    expect(yakuIds(scoreOk('223344m67p55p [456s] +8p'))).not.toContain('iipeikou');
  });

  it('haitei, houtei, rinshan and chankan', () => {
    expect(yakuIds(scoreOk('234m567m234p56p22s +7p', { isTsumo: true, isHaitei: true }))).toContain(
      'haitei_raoyue',
    );
    expect(yakuIds(scoreOk('234m567m234p56p22s +7p', { isHoutei: true }))).toContain(
      'houtei_raoyui',
    );
    expect(
      yakuIds(scoreOk('234m567m234p56p22s +7p', { isTsumo: true, isRinshan: true })),
    ).toContain('rinshan_kaihou');
    expect(yakuIds(scoreOk('234m567m234p56p22s +7p', { isChankan: true }))).toContain('chankan');
  });

  it('does not give haitei to a ron or houtei to a tsumo', () => {
    expect(yakuIds(scoreOk('234m567m234p56p22s +7p', { isHaitei: true }))).not.toContain(
      'haitei_raoyue',
    );
    expect(
      yakuIds(scoreOk('234m567m234p56p22s +7p', { isTsumo: true, isHoutei: true })),
    ).not.toContain('houtei_raoyui');
  });
});

describe('2-han yaku', () => {
  it('double riichi replaces riichi', () => {
    const result = scoreOk('234m567m234p56p22s +7p', { riichi: 'double' });
    expect(yakuIds(result)).toContain('double_riichi');
    expect(yakuIds(result)).not.toContain('riichi');
  });

  it('chiitoitsu', () => {
    const result = scoreOk('1133m5577p99s11z2z +2z');
    expect(yakuIds(result)).toContain('chiitoitsu');
    expect(result.fu).toBe(25);
  });

  it('sanshoku doujun', () => {
    expect(yakuIds(scoreOk('234m234p12s678m55z +3s', riichi))).not.toContain('sanshoku_doujun');
    expect(yakuIds(scoreOk('234m234p234s678m5z +5z'))).toContain('sanshoku_doujun');
    // Open, worth 1 rather than 2.
    const open = scoreOk('234m234s678m5z [234p] +5z');
    expect(open.yaku.find((y) => y.name === 'sanshoku_doujun')?.han).toBe(1);
  });

  it('ittsuu', () => {
    expect(yakuIds(scoreOk('123456789m234p5z +5z'))).toContain('ittsuu');
    expect(yakuIds(scoreOk('12345789m234p55z +6m'))).toContain('ittsuu');
    expect(yakuIds(scoreOk('123m456m67m234p55z +8m', riichi))).not.toContain('ittsuu');
  });

  it('chanta needs a terminal or honor in every block, and at least one run', () => {
    const chanta = scoreOk('123m789p123s99s11z +1z');
    expect(yakuIds(chanta)).toContain('chanta');
    expect(yakuIds(chanta)).not.toContain('junchan');
    // A hand with no run at all is honroutou + toitoi, not chanta.
    const allTriplets = scoreOk('111m999m111p99s11z +9s');
    expect(yakuIds(allTriplets)).not.toContain('chanta');
    expect(yakuIds(allTriplets)).toContain('honroutou');
  });

  it('toitoi and sanankou', () => {
    const result = scoreOk('111m333p555s77z22z +2z', { seatWind: 1 });
    expect(yakuIds(result)).toContain('toitoi');
    expect(yakuIds(result)).toContain('sanankou');
  });

  it('a triplet completed by ron is not concealed', () => {
    // Ron on 2z completes the fourth triplet by shanpon, so only three stay concealed.
    const ron = scoreOk('111m333p555s22z77z +2z', { seatWind: 1 });
    expect(yakuIds(ron)).toContain('sanankou');
    expect(ron.yakuman).toEqual([]);
    // The same hand by tsumo is four concealed triplets — suuankou.
    const tsumo = scoreOk('111m333p555s22z77z +2z', { seatWind: 1, isTsumo: true });
    expect(tsumo.yakuman).toEqual(['suuankou']);
  });

  it('sanshoku doukou', () => {
    expect(yakuIds(scoreOk('333m333p333s567m1z +1z'))).toContain('sanshoku_doukou');
    expect(yakuIds(scoreOk('333m333p444s567m1z +1z', riichi))).not.toContain('sanshoku_doukou');
  });

  it('sankantsu', () => {
    const result = scoreOk('55z11m <3333m> <5555p> <7777s> +1m');
    expect(yakuIds(result)).toContain('sankantsu');
  });

  it('shousangen', () => {
    const result = scoreOk('555z666z77z234m11p +1p');
    expect(yakuIds(result)).toContain('shousangen');
    expect(yakuIds(result)).toContain('yakuhai_haku');
    expect(yakuIds(result)).toContain('yakuhai_hatsu');
  });

  it('honroutou', () => {
    const result = scoreOk('111m999m111p99s11z +9s');
    expect(yakuIds(result)).toContain('honroutou');
    expect(yakuIds(result)).toContain('toitoi');
    expect(yakuIds(result)).not.toContain('tanyao');
  });

  it('honitsu, and chinitsu replacing it', () => {
    const honitsu = scoreOk('123456789m11z22z +2z', { seatWind: 1 });
    expect(yakuIds(honitsu)).toContain('honitsu');
    expect(yakuIds(honitsu)).not.toContain('chinitsu');
    expect(honitsu.yaku.find((y) => y.name === 'honitsu')?.han).toBe(3);

    const chinitsu = scoreOk('111m234m567m888m9m +9m');
    expect(yakuIds(chinitsu)).toContain('chinitsu');
    expect(yakuIds(chinitsu)).not.toContain('honitsu');
  });
});

describe('3+ han yaku', () => {
  it('junchan replaces chanta', () => {
    const result = scoreOk('123m789m123p99s11p +1p');
    expect(yakuIds(result)).toContain('junchan');
    expect(yakuIds(result)).not.toContain('chanta');
  });

  it('junchan is refused when an honor is present', () => {
    expect(yakuIds(scoreOk('123m789m123p99s11z +1z'))).not.toContain('junchan');
  });

  it('ryanpeikou replaces iipeikou', () => {
    const result = scoreOk('112233m445566p7s +7s');
    expect(yakuIds(result)).toContain('ryanpeikou');
    expect(yakuIds(result)).not.toContain('iipeikou');
    expect(yakuIds(result)).not.toContain('chiitoitsu');
  });

  it('chinitsu is worth 5 when open', () => {
    const result = scoreOk('111m234m56m88m [789m] +7m');
    expect(result.yaku.find((y) => y.name === 'chinitsu')?.han).toBe(5);
  });
});

describe('yakuman', () => {
  it('kokushi musou', () => {
    expect(scoreOk('19m19p19s1234567z +1m').yakuman).toEqual(['kokushi_musou']);
  });

  it('suuankou by tanki', () => {
    expect(scoreOk('111m333p555s777s2z +2z').yakuman).toEqual(['suuankou']);
  });

  it('daisangen', () => {
    expect(scoreOk('555z666z777z234m1p +1p').yakuman).toEqual(['daisangen']);
  });

  it('shousuushii and daisuushii', () => {
    expect(scoreOk('111z222z333z44z56m +7m').yakuman).toEqual(['shousuushii']);
    expect(scoreOk('111z222z333z444z5m +5m').yakuman).toContain('daisuushii');
  });

  it('tsuuiisou', () => {
    // Ron on the pair, so the four wind triplets all stay concealed: three distinct yakuman.
    const result = scoreOk('111z222z333z444z5z +5z');
    expect(result.yakuman.sort()).toEqual(['daisuushii', 'suuankou', 'tsuuiisou']);
    expect(result.payments.fromDiscarder).toBe(3 * 8000 * 4);
  });

  it('chinroutou', () => {
    expect(scoreOk('111m999m111p999s9p +9p').yakuman).toContain('chinroutou');
  });

  it('ryuuiisou', () => {
    expect(scoreOk('234s234s666s888s6z +6z').yakuman).toContain('ryuuiisou');
    expect(scoreOk('234s234s555s888s6z +6z', riichi).yakuman).not.toContain('ryuuiisou');
  });

  it('chuuren poutou', () => {
    expect(scoreOk('1112345678999m +5m').yakuman).toContain('chuuren_poutou');
    // A chinitsu that is one 9m short of the nine-gates shape.
    expect(scoreOk('111m234m567m888m9m +9m').yakuman).not.toContain('chuuren_poutou');
  });

  it('suukantsu', () => {
    const result = scoreOk('1z <1111m> <3333m> <5555p> <7777s> +1z');
    expect(result.yakuman).toContain('suukantsu');
  });

  it('tenhou and chiihou come from the context', () => {
    expect(scoreOk('234m567m234p56p22s +7p', { isTenhou: true }).yakuman).toEqual(['tenhou']);
    expect(scoreOk('234m567m234p56p22s +7p', { isChiihou: true }).yakuman).toEqual(['chiihou']);
  });

  it('stacks distinct yakuman without doubling any of them', () => {
    // Suuankou + tsuuiisou: 2 × 8000 base, not 2 × (2 × 8000).
    const result = scoreOk('111z222z333z555z6z +6z', { isTsumo: true });
    expect(result.yakuman).toContain('suuankou');
    expect(result.yakuman).toContain('tsuuiisou');
    expect(result.payments.total).toBe(8000 * 2 * 4);
  });

  it('ignores ordinary yaku, dora and fu entirely', () => {
    const result = scoreOk('19m19p19s1234567z +1m', {
      riichi: 'riichi',
      doraIndicators: [ind('9m')],
    });
    expect(result.yaku).toEqual([]);
    expect(result.dora).toBe(0);
    expect(result.fu).toBe(0);
    expect(result.limitName).toBe('yakuman');
  });
});

describe('yakuless hands', () => {
  it('are not wins', () => {
    // Open, with a terminal, and no yaku anywhere.
    expect(score('123m45p11z [789s] [345p] +6p')).toBeNull();
  });

  it('are not rescued by dora', () => {
    // 2m indicates 3m, which the hand holds — four han of dora and still not a win.
    expect(
      score('123m45p11z [789s] [345p] +6p', {
        doraIndicators: [ind('2m'), ind('2m'), ind('2m'), ind('2m')],
      }),
    ).toBeNull();
  });

  it('are not produced by an incomplete shape', () => {
    expect(score('123m456p789s11z22z +3z')).toBeNull();
  });
});

describe('dora', () => {
  it('adds han but is reported separately', () => {
    const result = scoreOk('234m567m234p56p22s +7p', { doraIndicators: [ind('1m')] });
    expect(result.dora).toBe(1);
    expect(result.han).toBe(result.yaku.reduce((s, y) => s + y.han, 0) + 1);
  });

  it('counts red fives', () => {
    const result = scoreOk('234m067m234p56p22s +7p');
    expect(result.redDora).toBe(1);
  });

  it('counts ura only for a riichi hand', () => {
    const withRiichi = scoreOk('234m567m234p56p22s +7p', {
      riichi: 'riichi',
      uraIndicators: [ind('1m')],
    });
    expect(withRiichi.uraDora).toBe(1);

    const withoutRiichi = scoreOk('234m567m234p56p22s +7p', { uraIndicators: [ind('1m')] });
    expect(withoutRiichi.uraDora).toBe(0);
  });

  it('counts one han per matching tile per indicator', () => {
    const result = scoreOk('234m567m234p56p22s +7p', {
      doraIndicators: [ind('1s'), ind('1s')],
    });
    expect(result.dora).toBe(4);
  });
});

describe('the yaku tables', () => {
  it('gives every yaku id a han value', () => {
    for (const [id, value] of Object.entries(YAKU_HAN)) {
      expect({ id, positive: value.closed > 0 }).toEqual({ id, positive: true });
    }
  });

  it('never lets a weaker yaku exclude a stronger one', () => {
    for (const [winner, loser] of YAKU_EXCLUSIONS) {
      expect(YAKU_HAN[winner]).toBeDefined();
      expect(YAKU_HAN[loser]).toBeDefined();
      expect(YAKU_HAN[winner].closed).toBeGreaterThanOrEqual(YAKU_HAN[loser].closed);
    }
  });
});
