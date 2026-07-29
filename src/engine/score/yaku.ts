/**
 * Yaku detection.
 *
 * Spec: `docs/01-ruleset.md` §10, `docs/04-game-engine.md` §2.1.
 *
 * Every yaku is a predicate over one *reading* (a decomposition plus which block the winning tile
 * completed) and the win context. They are independently testable and none of them mutates state.
 *
 * Evaluation order, per the spec:
 *
 * 1. Yakuman first. If any applies, ordinary yaku, dora and fu are all irrelevant.
 * 2. Otherwise run every predicate and sum han, taking the open value when the hand is open.
 * 3. Apply the exclusion table — a table, not a scattering of `if`s.
 * 4. Zero yaku han is not a legal win, whatever the dora count.
 * 5. Dora is added last: it raises the value of a win, it never creates one.
 */

import {
  KIND_EAST,
  KIND_HAKU,
  KIND_HATSU,
  TILE_KIND_COUNT,
  isHonorKind,
  isSimpleKind,
  isTerminalKind,
  isYaochuuKind,
  suitOfKind,
} from '@contracts/tiles.js';
import type { RuleConfig, Wind, YakuId, YakuValue } from '@contracts/actions.js';
import type { TileKind } from '@contracts/tiles.js';

import type { Meld } from '../meld.js';
import type { TileCounts } from '../parse/counts.js';
import type { Block } from '../parse/decompose.js';
import { concealedTripletCount, kanCount } from './context.js';
import type { Reading, WinContext } from './context.js';

/** Closed and open han values. `null` open means the yaku is unavailable to an open hand. */
export interface YakuHan {
  closed: number;
  open: number | null;
}

/** `docs/01-ruleset.md` §10. Yakuman are handled separately and are not in this table. */
export const YAKU_HAN: Readonly<Record<YakuId, YakuHan>> = {
  riichi: { closed: 1, open: null },
  ippatsu: { closed: 1, open: null },
  menzen_tsumo: { closed: 1, open: null },
  pinfu: { closed: 1, open: null },
  tanyao: { closed: 1, open: 1 },
  yakuhai_haku: { closed: 1, open: 1 },
  yakuhai_hatsu: { closed: 1, open: 1 },
  yakuhai_chun: { closed: 1, open: 1 },
  yakuhai_seat_wind: { closed: 1, open: 1 },
  yakuhai_round_wind: { closed: 1, open: 1 },
  iipeikou: { closed: 1, open: null },
  haitei_raoyue: { closed: 1, open: 1 },
  houtei_raoyui: { closed: 1, open: 1 },
  rinshan_kaihou: { closed: 1, open: 1 },
  chankan: { closed: 1, open: 1 },
  double_riichi: { closed: 2, open: null },
  chiitoitsu: { closed: 2, open: null },
  sanshoku_doujun: { closed: 2, open: 1 },
  ittsuu: { closed: 2, open: 1 },
  chanta: { closed: 2, open: 1 },
  toitoi: { closed: 2, open: 2 },
  sanankou: { closed: 2, open: 2 },
  sanshoku_doukou: { closed: 2, open: 2 },
  sankantsu: { closed: 2, open: 2 },
  shousangen: { closed: 2, open: 2 },
  honroutou: { closed: 2, open: 2 },
  honitsu: { closed: 3, open: 2 },
  junchan: { closed: 3, open: 2 },
  ryanpeikou: { closed: 3, open: null },
  chinitsu: { closed: 6, open: 5 },
  // Yakuman — present so the record is total; their han are never read.
  kokushi_musou: { closed: 13, open: null },
  suuankou: { closed: 13, open: null },
  daisangen: { closed: 13, open: 13 },
  shousuushii: { closed: 13, open: 13 },
  daisuushii: { closed: 13, open: 13 },
  tsuuiisou: { closed: 13, open: 13 },
  chinroutou: { closed: 13, open: 13 },
  ryuuiisou: { closed: 13, open: 13 },
  chuuren_poutou: { closed: 13, open: null },
  suukantsu: { closed: 13, open: 13 },
  tenhou: { closed: 13, open: null },
  chiihou: { closed: 13, open: null },
};

/**
 * `[winner, loser]` — when the winner is present, the loser is dropped.
 *
 * A table rather than ad-hoc conditions, so that adding a rule profile later means editing data.
 */
export const YAKU_EXCLUSIONS: readonly (readonly [YakuId, YakuId])[] = [
  ['double_riichi', 'riichi'],
  ['ryanpeikou', 'iipeikou'],
  ['junchan', 'chanta'],
  ['chinitsu', 'honitsu'],
];

/** Everything a predicate needs, computed once per hand rather than per predicate. */
export interface YakuInput {
  reading: Reading;
  ctx: WinContext;
  rules: RuleConfig;
  melds: readonly Meld[];
  isMenzen: boolean;
  /** Concealed tiles **plus** meld tiles — the whole 14. */
  allCounts: TileCounts;
}

const WIND_KINDS: readonly TileKind[] = [KIND_EAST, KIND_EAST + 1, KIND_EAST + 2, KIND_EAST + 3];
const DRAGON_KINDS: readonly TileKind[] = [KIND_HAKU, KIND_HAKU + 1, KIND_HAKU + 2];
/** 2s 3s 4s 6s 8s and Hatsu — the only tiles ryuuiisou permits. */
const GREEN_KINDS: ReadonlySet<TileKind> = new Set([19, 20, 21, 23, 25, KIND_HATSU]);

function tripletBlocks(blocks: readonly Block[]): Block[] {
  return blocks.filter((b) => b.type === 'koutsu' || b.type === 'kantsu');
}

function runBlocks(blocks: readonly Block[]): Block[] {
  return blocks.filter((b) => b.type === 'shuntsu');
}

function pairBlock(blocks: readonly Block[]): Block | undefined {
  return blocks.find((b) => b.type === 'pair');
}

/** Kinds a block covers: three consecutive for a run, one repeated otherwise. */
function blockKinds(block: Block): TileKind[] {
  if (block.type === 'shuntsu') return [block.kind, block.kind + 1, block.kind + 2];
  return [block.kind];
}

function blockHasYaochuu(block: Block): boolean {
  return blockKinds(block).some(isYaochuuKind);
}

function blockHasTerminal(block: Block): boolean {
  return blockKinds(block).some(isTerminalKind);
}

function windKindFor(wind: Wind): TileKind {
  return KIND_EAST + wind;
}

// ---------------------------------------------------------------------------
// Ordinary yaku
// ---------------------------------------------------------------------------

/**
 * Pinfu: closed, four runs, a pair worth no fu, and a two-sided wait.
 *
 * Equivalently, the only hand shape that scores no fu at all beyond the base — which is why
 * pinfu tsumo is 20 fu and everything else is not.
 */
export function isPinfu(input: YakuInput): boolean {
  const { reading, ctx, isMenzen } = input;
  if (!isMenzen) return false;
  if (reading.decomposition.form !== 'standard') return false;
  if (reading.waitType !== 'ryanmen') return false;
  const blocks = reading.decomposition.blocks;
  if (runBlocks(blocks).length !== 4) return false;
  const pair = pairBlock(blocks);
  if (pair === undefined) return false;
  return !isValuePairKind(pair.kind, ctx);
}

/** A pair worth fu, and therefore one that rules pinfu out: a dragon, the seat wind, the round wind. */
export function isValuePairKind(kind: TileKind, ctx: WinContext): boolean {
  return valuePairFu(kind, ctx) > 0;
}

/**
 * Fu for the pair: 2 for a dragon or for a wind matching one of the player's, and **4** when one
 * wind matches both — South in South 2 for the South seat.
 *
 * The double-wind pair is a genuine rule fork; the conformance corpus settles it. Tenhou pays 4
 * (`docs/01-ruleset.md` §11), which is what the replay in `test/corpus/` measured against real
 * games — a South-4 hand there scores 40 fu, and only the 4-fu reading reaches it.
 */
export function valuePairFu(kind: TileKind, ctx: WinContext): number {
  if (DRAGON_KINDS.includes(kind)) return 2;
  const matches =
    Number(kind === windKindFor(ctx.seatWind)) + Number(kind === windKindFor(ctx.roundWind));
  return matches * 2;
}

function isTanyao(input: YakuInput): boolean {
  const { allCounts, rules, isMenzen } = input;
  if (!isMenzen && !rules.kuitan) return false;
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    if (allCounts[k]! > 0 && !isSimpleKind(k)) return false;
  }
  return true;
}

/** Two identical runs, counted once. Ryanpeikou (two such pairs) replaces it via the exclusion table. */
function iipeikouPairs(blocks: readonly Block[]): number {
  const byKind = new Map<TileKind, number>();
  for (const run of runBlocks(blocks)) {
    if (run.fromMeld) continue;
    byKind.set(run.kind, (byKind.get(run.kind) ?? 0) + 1);
  }
  let pairs = 0;
  for (const count of byKind.values()) pairs += Math.floor(count / 2);
  return pairs;
}

function isSanshokuDoujun(blocks: readonly Block[]): boolean {
  const ranks = new Map<number, Set<string>>();
  for (const run of runBlocks(blocks)) {
    if (isHonorKind(run.kind)) continue;
    const rank = run.kind % 9;
    const suits = ranks.get(rank) ?? new Set<string>();
    suits.add(suitOfKind(run.kind));
    ranks.set(rank, suits);
  }
  for (const suits of ranks.values()) if (suits.size === 3) return true;
  return false;
}

function isSanshokuDoukou(blocks: readonly Block[]): boolean {
  const ranks = new Map<number, Set<string>>();
  for (const triplet of tripletBlocks(blocks)) {
    if (isHonorKind(triplet.kind)) continue;
    const rank = triplet.kind % 9;
    const suits = ranks.get(rank) ?? new Set<string>();
    suits.add(suitOfKind(triplet.kind));
    ranks.set(rank, suits);
  }
  for (const suits of ranks.values()) if (suits.size === 3) return true;
  return false;
}

function isIttsuu(blocks: readonly Block[]): boolean {
  const bySuit = new Map<string, Set<number>>();
  for (const run of runBlocks(blocks)) {
    if (isHonorKind(run.kind)) continue;
    const suit = suitOfKind(run.kind);
    const starts = bySuit.get(suit) ?? new Set<number>();
    starts.add(run.kind % 9);
    bySuit.set(suit, starts);
  }
  for (const starts of bySuit.values()) {
    if (starts.has(0) && starts.has(3) && starts.has(6)) return true;
  }
  return false;
}

/**
 * Chanta / junchan require at least one run.
 *
 * Without one the hand is all terminal-or-honour triplets, which is honroutou (+ toitoi), and
 * Tenhou does not additionally award chanta there. This is the convention the conformance corpus
 * will confirm; it is called out because it is a real fork in the rules, not an oversight.
 */
function isChanta(blocks: readonly Block[]): boolean {
  if (runBlocks(blocks).length === 0) return false;
  return blocks.every(blockHasYaochuu);
}

function isJunchan(blocks: readonly Block[]): boolean {
  if (runBlocks(blocks).length === 0) return false;
  return blocks.every(blockHasTerminal);
}

function isHonroutou(allCounts: TileCounts): boolean {
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    if (allCounts[k]! > 0 && !isYaochuuKind(k)) return false;
  }
  return true;
}

function isShousangen(blocks: readonly Block[]): boolean {
  const dragonTriplets = tripletBlocks(blocks).filter((b) => DRAGON_KINDS.includes(b.kind));
  const pair = pairBlock(blocks);
  return dragonTriplets.length === 2 && pair !== undefined && DRAGON_KINDS.includes(pair.kind);
}

/** How many distinct suits the hand uses, and whether it uses any honors. */
function suitProfile(allCounts: TileCounts): { suits: Set<string>; hasHonors: boolean } {
  const suits = new Set<string>();
  let hasHonors = false;
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    if (allCounts[k]! === 0) continue;
    if (isHonorKind(k)) hasHonors = true;
    else suits.add(suitOfKind(k));
  }
  return { suits, hasHonors };
}

// ---------------------------------------------------------------------------
// Yakuman
// ---------------------------------------------------------------------------

function isChuurenPoutou(allCounts: TileCounts, isMenzen: boolean): boolean {
  if (!isMenzen) return false;
  const { suits, hasHonors } = suitProfile(allCounts);
  if (hasHonors || suits.size !== 1) return false;
  const base = [...suits][0] === 'm' ? 0 : [...suits][0] === 'p' ? 9 : 18;
  const required = [3, 1, 1, 1, 1, 1, 1, 1, 3];
  let extras = 0;
  for (let r = 0; r < 9; r++) {
    const have = allCounts[base + r]!;
    const need = required[r]!;
    if (have < need) return false;
    extras += have - need;
  }
  return extras === 1;
}

function isRyuuiisou(allCounts: TileCounts): boolean {
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    if (allCounts[k]! > 0 && !GREEN_KINDS.has(k)) return false;
  }
  return true;
}

function isChinroutou(allCounts: TileCounts): boolean {
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    if (allCounts[k]! > 0 && !isTerminalKind(k)) return false;
  }
  return true;
}

function isTsuuiisou(allCounts: TileCounts): boolean {
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    if (allCounts[k]! > 0 && !isHonorKind(k)) return false;
  }
  return true;
}

/**
 * The yakuman present in this reading.
 *
 * Distinct yakuman stack (suuankou + tsuuiisou is 2×); double yakuman are disabled, so
 * kokushi-13-wait and suuankou-tanki are not separate entries.
 */
export function detectYakuman(input: YakuInput): YakuId[] {
  const { reading, ctx, melds, isMenzen, allCounts } = input;
  const blocks = reading.decomposition.blocks;
  const found: YakuId[] = [];

  if (ctx.isTenhou) found.push('tenhou');
  if (ctx.isChiihou) found.push('chiihou');

  if (reading.decomposition.form === 'kokushi') {
    found.push('kokushi_musou');
    // Kokushi shares no structure with the set-based yakuman; the tile-based ones below cannot
    // apply either, since the shape spans all thirteen yaochuu kinds.
    return found;
  }

  if (reading.decomposition.form === 'standard') {
    const triplets = tripletBlocks(blocks);
    const pair = pairBlock(blocks);

    if (concealedTripletCount(reading, ctx.isTsumo) === 4) found.push('suuankou');

    const dragonTriplets = triplets.filter((b) => DRAGON_KINDS.includes(b.kind));
    if (dragonTriplets.length === 3) found.push('daisangen');

    const windTriplets = triplets.filter((b) => WIND_KINDS.includes(b.kind));
    if (windTriplets.length === 4) found.push('daisuushii');
    else if (windTriplets.length === 3 && pair !== undefined && WIND_KINDS.includes(pair.kind)) {
      found.push('shousuushii');
    }

    if (kanCount(melds) === 4) found.push('suukantsu');
  }

  if (isTsuuiisou(allCounts)) found.push('tsuuiisou');
  if (isChinroutou(allCounts)) found.push('chinroutou');
  if (isRyuuiisou(allCounts)) found.push('ryuuiisou');
  if (isChuurenPoutou(allCounts, isMenzen)) found.push('chuuren_poutou');

  return found;
}

// ---------------------------------------------------------------------------

/** All ordinary yaku for a reading, after exclusions. Empty means the hand cannot be won. */
export function detectYaku(input: YakuInput): YakuValue[] {
  const { reading, ctx, melds, isMenzen, allCounts } = input;
  const form = reading.decomposition.form;
  const blocks = reading.decomposition.blocks;
  const found: YakuId[] = [];

  // --- situational ---
  if (ctx.riichi === 'double') found.push('double_riichi');
  else if (ctx.riichi === 'riichi') found.push('riichi');
  if (ctx.ippatsu && ctx.riichi !== 'none') found.push('ippatsu');
  if (isMenzen && ctx.isTsumo) found.push('menzen_tsumo');
  if (ctx.isHaitei && ctx.isTsumo) found.push('haitei_raoyue');
  if (ctx.isHoutei && !ctx.isTsumo) found.push('houtei_raoyui');
  if (ctx.isRinshan && ctx.isTsumo) found.push('rinshan_kaihou');
  if (ctx.isChankan && !ctx.isTsumo) found.push('chankan');

  // --- tile-based: apply to every form ---
  if (isTanyao(input)) found.push('tanyao');
  if (isHonroutou(allCounts)) found.push('honroutou');
  const { suits, hasHonors } = suitProfile(allCounts);
  if (suits.size === 1 && !hasHonors) found.push('chinitsu');
  else if (suits.size <= 1) found.push('honitsu');

  if (form === 'chiitoi') {
    found.push('chiitoitsu');
  } else if (form === 'standard') {
    if (isPinfu(input)) found.push('pinfu');

    for (const triplet of tripletBlocks(blocks)) {
      if (triplet.kind === KIND_HAKU) found.push('yakuhai_haku');
      else if (triplet.kind === KIND_HAKU + 1) found.push('yakuhai_hatsu');
      else if (triplet.kind === KIND_HAKU + 2) found.push('yakuhai_chun');
      if (triplet.kind === windKindFor(ctx.seatWind)) found.push('yakuhai_seat_wind');
      if (triplet.kind === windKindFor(ctx.roundWind)) found.push('yakuhai_round_wind');
    }

    const peikou = iipeikouPairs(blocks);
    if (isMenzen && peikou >= 2) found.push('ryanpeikou');
    else if (isMenzen && peikou === 1) found.push('iipeikou');

    if (isSanshokuDoujun(blocks)) found.push('sanshoku_doujun');
    if (isIttsuu(blocks)) found.push('ittsuu');
    if (isJunchan(blocks)) found.push('junchan');
    if (isChanta(blocks)) found.push('chanta');
    if (tripletBlocks(blocks).length === 4) found.push('toitoi');
    if (concealedTripletCount(reading, ctx.isTsumo) === 3) found.push('sanankou');
    if (isSanshokuDoukou(blocks)) found.push('sanshoku_doukou');
    if (kanCount(melds) === 3) found.push('sankantsu');
    if (isShousangen(blocks)) found.push('shousangen');
  }

  return toYakuValues(found, isMenzen);
}

/** Apply the exclusion table and the closed/open han values, dropping anything unavailable. */
export function toYakuValues(ids: readonly YakuId[], isMenzen: boolean): YakuValue[] {
  const present = new Set(ids);
  for (const [winner, loser] of YAKU_EXCLUSIONS) {
    if (present.has(winner)) present.delete(loser);
  }

  const out: YakuValue[] = [];
  // Preserve the declared order of YAKU_HAN so the client always renders yaku in the same order.
  for (const id of Object.keys(YAKU_HAN) as YakuId[]) {
    if (!present.has(id)) continue;
    const value = YAKU_HAN[id];
    const han = isMenzen ? value.closed : value.open;
    if (han === null) continue;
    // Yakuman never reach here: detectYakuman short-circuits before ordinary scoring.
    out.push({ name: id, han });
  }
  return out;
}
