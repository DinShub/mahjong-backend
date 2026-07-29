/**
 * Tenhou yaku ids ↔ the engine's `YakuId`s. Dev-only.
 *
 * Spec: `docs/01-ruleset.md` §10.
 *
 * Tenhou numbers its yaku 0…54 in a fixed order that includes dora as "yaku" 52–54. The engine
 * keeps dora out of the yaku list and reports it in separate counters, so the mapping is not quite
 * one-to-one and this file is where the differences are written down rather than being buried in
 * a comparison function.
 *
 * Two structural differences, both benign:
 *
 * - Tenhou has a *separate id per wind* (10–13 seat, 14–17 round); the engine has one id for each
 *   of `yakuhai_seat_wind` and `yakuhai_round_wind`. A double east therefore appears as two
 *   entries on both sides, which is what makes them comparable.
 * - Tenhou splits kokushi 13-wait (48), suuankou tanki (41) and junsei chuuren (46) into their own
 *   ids. The engine does not, because they only exist to carry a double yakuman and this ruleset
 *   has those off (`docs/01-ruleset.md` §13, and the M0 note in `tasks/backlog.md`) — as does
 *   Tenhou's 段位戦, so they are expected to score 13 han like their parents. They fold into them.
 */

import type { YakuId } from '../../src/contracts/actions.js';

/** Tenhou ids for dora, ura dora and red fives — counted, never listed as yaku. */
export const TENHOU_DORA = 52;
export const TENHOU_URA_DORA = 53;
export const TENHOU_RED_DORA = 54;

/**
 * `null` means "the engine deliberately has no such yaku".
 *
 * There is exactly one such entry: renhou (36), which this ruleset disables. A hand scoring it in
 * the corpus is a ruleset mismatch and the replay reports it as such rather than as an engine bug.
 */
export const TENHOU_YAKU: readonly (YakuId | null)[] = [
  'menzen_tsumo', // 0
  'riichi', // 1
  'ippatsu', // 2
  'chankan', // 3
  'rinshan_kaihou', // 4
  'haitei_raoyue', // 5
  'houtei_raoyui', // 6
  'pinfu', // 7
  'tanyao', // 8
  'iipeikou', // 9
  'yakuhai_seat_wind', // 10 — east
  'yakuhai_seat_wind', // 11 — south
  'yakuhai_seat_wind', // 12 — west
  'yakuhai_seat_wind', // 13 — north
  'yakuhai_round_wind', // 14 — east
  'yakuhai_round_wind', // 15 — south
  'yakuhai_round_wind', // 16 — west
  'yakuhai_round_wind', // 17 — north
  'yakuhai_haku', // 18
  'yakuhai_hatsu', // 19
  'yakuhai_chun', // 20
  'double_riichi', // 21
  'chiitoitsu', // 22
  'chanta', // 23
  'ittsuu', // 24
  'sanshoku_doujun', // 25
  'sanshoku_doukou', // 26
  'sankantsu', // 27
  'toitoi', // 28
  'sanankou', // 29
  'shousangen', // 30
  'honroutou', // 31
  'ryanpeikou', // 32
  'junchan', // 33
  'honitsu', // 34
  'chinitsu', // 35
  null, // 36 — renhou, disabled by this ruleset
  'tenhou', // 37
  'chiihou', // 38
  'daisangen', // 39
  'suuankou', // 40
  'suuankou', // 41 — tanki; a double yakuman only where those are enabled
  'tsuuiisou', // 42
  'ryuuiisou', // 43
  'chinroutou', // 44
  'chuuren_poutou', // 45
  'chuuren_poutou', // 46 — junsei; likewise
  'kokushi_musou', // 47
  'kokushi_musou', // 48 — 13-wait; likewise
  'daisuushii', // 49
  'shousuushii', // 50
  'suukantsu', // 51
];

export function isDoraId(id: number): boolean {
  return id === TENHOU_DORA || id === TENHOU_URA_DORA || id === TENHOU_RED_DORA;
}

/** The engine yaku a Tenhou id maps to. Throws on an id outside the table. */
export function engineYaku(id: number): YakuId | null {
  if (id < 0 || id >= TENHOU_YAKU.length)
    throw new RangeError(`Unknown Tenhou yaku id: ${String(id)}`);
  return TENHOU_YAKU[id]!;
}

/** Japanese-ish label, for readable divergence reports. */
export function yakuLabel(id: number): string {
  if (id === TENHOU_DORA) return 'dora';
  if (id === TENHOU_URA_DORA) return 'ura';
  if (id === TENHOU_RED_DORA) return 'aka';
  return TENHOU_YAKU[id] ?? `tenhou#${String(id)}`;
}
