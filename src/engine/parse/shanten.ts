/**
 * Shanten — how many tile exchanges away from tenpai a hand is.
 *
 * Spec: `docs/04-game-engine.md` §1.2.
 *
 * Three independent values; the hand's shanten is the minimum. `-1` means the hand is already
 * complete, `0` means tenpai.
 *
 * All three take `counts` (the concealed tiles only) plus `meldCount`. Melds already count as
 * completed sets; chiitoitsu and kokushi are unavailable once a hand is open.
 */

import { TILE_KIND_COUNT, YAOCHUU_KINDS, isHonorKind } from '@contracts/tiles.js';

import { distinctKinds } from './counts.js';
import type { TileCounts } from './counts.js';

/** Larger than any reachable shanten, used where a form does not apply at all. */
export const SHANTEN_UNREACHABLE = 99;

/**
 * Standard 4-sets-and-a-pair shanten.
 *
 * ```
 * shanten = 8 − 2·sets − twoTileBlocks        (sets + twoTileBlocks ≤ 5)
 * ```
 *
 * plus 1 when the five blocks contain no pair, since there is then no room left for one.
 *
 * The search walks the 34 kinds in ascending order. Once it has moved past kind `i`, no block can
 * still start at `i`, so "use none of the remaining copies of `i`" collapses to zeroing that kind
 * and advancing — which is what keeps the naive recursion fast enough to run inside `waits()`.
 *
 * Note it may split four identical tiles into two pairs. That is harmless: two pairs cost two
 * blocks and contribute two, exactly what the triplet they came from would have contributed for
 * one block, so the split is never strictly better and the minimum is unaffected.
 */
export function standardShanten(counts: TileCounts, meldCount = 0): number {
  const work = counts;
  let best = SHANTEN_UNREACHABLE;

  const evaluate = (sets: number, twoTile: number, pairs: number): void => {
    let value = 8 - 2 * sets - twoTile;
    if (sets + twoTile === 5 && pairs === 0) value += 1;
    if (value < best) best = value;
  };

  const search = (from: number, sets: number, twoTile: number, pairs: number): void => {
    let i = from;
    while (i < TILE_KIND_COUNT && work[i] === 0) i++;
    if (i >= TILE_KIND_COUNT || sets + twoTile >= 5) {
      evaluate(sets, twoTile, pairs);
      return;
    }

    const isSuited = !isHonorKind(i);
    const rank = i % 9;

    // Completed sets first: they are worth twice a partial, so finding them early raises `best`
    // and lets the weaker branches be cut by nothing more than the block cap.
    if (work[i]! >= 3 && sets < 4) {
      work[i]! -= 3;
      search(i, sets + 1, twoTile, pairs);
      work[i]! += 3;
    }
    if (isSuited && rank <= 6 && work[i + 1]! > 0 && work[i + 2]! > 0 && sets < 4) {
      work[i]!--;
      work[i + 1]!--;
      work[i + 2]!--;
      search(i, sets + 1, twoTile, pairs);
      work[i]!++;
      work[i + 1]!++;
      work[i + 2]!++;
    }

    // Two-tile blocks.
    if (work[i]! >= 2) {
      work[i]! -= 2;
      search(i, sets, twoTile + 1, pairs + 1);
      work[i]! += 2;
    }
    if (isSuited && rank <= 7 && work[i + 1]! > 0) {
      // ryanmen or penchan
      work[i]!--;
      work[i + 1]!--;
      search(i, sets, twoTile + 1, pairs);
      work[i]!++;
      work[i + 1]!++;
    }
    if (isSuited && rank <= 6 && work[i + 2]! > 0) {
      // kanchan
      work[i]!--;
      work[i + 2]!--;
      search(i, sets, twoTile + 1, pairs);
      work[i]!++;
      work[i + 2]!++;
    }

    // Every remaining copy of `i` is a floater.
    const held = work[i]!;
    work[i] = 0;
    search(i + 1, sets, twoTile, pairs);
    work[i] = held;
  };

  search(0, meldCount, 0, 0);
  return best;
}

/**
 * Chiitoitsu shanten: `6 − pairs + max(0, 7 − distinctKinds)`.
 *
 * The second term is the one everybody forgets: `1111m 2222m 3333m 44m` holds four pairs but only
 * four distinct kinds, so it can never reach seven pairs without three fresh kinds.
 */
export function chiitoiShanten(counts: TileCounts, meldCount = 0): number {
  if (meldCount > 0) return SHANTEN_UNREACHABLE;
  let pairs = 0;
  for (let k = 0; k < TILE_KIND_COUNT; k++) if (counts[k]! >= 2) pairs++;
  const distinct = distinctKinds(counts);
  return 6 - pairs + Math.max(0, 7 - distinct);
}

/** Kokushi musou shanten: `13 − distinctYaochuuKinds − (holdsAnyYaochuuPair ? 1 : 0)`. */
export function kokushiShanten(counts: TileCounts, meldCount = 0): number {
  if (meldCount > 0) return SHANTEN_UNREACHABLE;
  let distinct = 0;
  let hasPair = false;
  for (const kind of YAOCHUU_KINDS) {
    const n = counts[kind]!;
    if (n > 0) distinct++;
    if (n >= 2) hasPair = true;
  }
  return 13 - distinct - (hasPair ? 1 : 0);
}

export interface ShantenBreakdown {
  standard: number;
  chiitoi: number;
  kokushi: number;
  /** The minimum, i.e. the hand's actual shanten. */
  value: number;
}

/** All three forms plus their minimum. */
export function shantenBreakdown(counts: TileCounts, meldCount = 0): ShantenBreakdown {
  const standard = standardShanten(counts, meldCount);
  const chiitoi = chiitoiShanten(counts, meldCount);
  const kokushi = kokushiShanten(counts, meldCount);
  return { standard, chiitoi, kokushi, value: Math.min(standard, chiitoi, kokushi) };
}

/** The hand's shanten: `-1` complete, `0` tenpai. */
export function shanten(counts: TileCounts, meldCount = 0): number {
  return Math.min(
    standardShanten(counts, meldCount),
    chiitoiShanten(counts, meldCount),
    kokushiShanten(counts, meldCount),
  );
}
