/**
 * Completion and wait detection.
 *
 * Spec: `docs/04-game-engine.md` §1.4.
 *
 * `isComplete()` is a **shape** check only. Yaku are checked separately, and a shape-complete but
 * yakuless hand still causes furiten — which is why furiten is computed from `waits()` and never
 * from "tiles I could actually score on".
 *
 * Every function here mutates `counts` in place and restores it before returning, so the caller's
 * array is unchanged but must not be shared across threads (it isn't; the engine is synchronous).
 */

import { TILE_KIND_COUNT, YAOCHUU_KINDS, isHonorKind } from '@contracts/tiles.js';
import type { TileKind } from '@contracts/tiles.js';

import { countsTotal, distinctKinds } from './counts.js';
import type { TileCounts } from './counts.js';

/** Can the remaining tiles be split into exactly `need` sets, using every one of them? */
function canFormSets(work: Uint8Array, need: number): boolean {
  let i = 0;
  while (i < TILE_KIND_COUNT && work[i] === 0) i++;
  if (i >= TILE_KIND_COUNT) return need === 0;
  if (need === 0) return false;

  if (work[i]! >= 3) {
    work[i]! -= 3;
    const ok = canFormSets(work, need - 1);
    work[i]! += 3;
    if (ok) return true;
  }

  if (!isHonorKind(i) && i % 9 <= 6 && work[i + 1]! > 0 && work[i + 2]! > 0) {
    work[i]!--;
    work[i + 1]!--;
    work[i + 2]!--;
    const ok = canFormSets(work, need - 1);
    work[i]!++;
    work[i + 1]!++;
    work[i + 2]!++;
    if (ok) return true;
  }

  return false;
}

/** Four sets and a pair, counting `meldCount` declared melds as sets. */
export function isCompleteStandard(counts: TileCounts, meldCount = 0): boolean {
  const need = 4 - meldCount;
  if (need < 0) return false;
  if (countsTotal(counts) !== need * 3 + 2) return false;

  const work = counts;
  for (let pairKind = 0; pairKind < TILE_KIND_COUNT; pairKind++) {
    if (work[pairKind]! < 2) continue;
    work[pairKind]! -= 2;
    const ok = canFormSets(work, need);
    work[pairKind]! += 2;
    if (ok) return true;
  }
  return false;
}

/** Seven distinct pairs. Four of a kind counts once, so it can never stand in for two of them. */
export function isCompleteChiitoi(counts: TileCounts, meldCount = 0): boolean {
  if (meldCount > 0) return false;
  if (countsTotal(counts) !== 14) return false;
  if (distinctKinds(counts) !== 7) return false;
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    const n = counts[k]!;
    if (n !== 0 && n !== 2) return false;
  }
  return true;
}

/** All 13 yaochuu kinds plus one duplicate. */
export function isCompleteKokushi(counts: TileCounts, meldCount = 0): boolean {
  if (meldCount > 0) return false;
  if (countsTotal(counts) !== 14) return false;
  let pairs = 0;
  for (const kind of YAOCHUU_KINDS) {
    const n = counts[kind]!;
    if (n === 0) return false;
    if (n === 2) pairs++;
    else if (n !== 1) return false;
  }
  return pairs === 1;
}

/** Standard **or** chiitoitsu **or** kokushi. Shape only — no yaku requirement. */
export function isComplete(counts: TileCounts, meldCount = 0): boolean {
  return (
    isCompleteStandard(counts, meldCount) ||
    isCompleteChiitoi(counts, meldCount) ||
    isCompleteKokushi(counts, meldCount)
  );
}

/**
 * The kinds that would complete this hand.
 *
 * Add one of each of the 34 kinds, test, remove — 34 cheap checks and no cleverness, per the spec.
 *
 * Deliberately a pure **shape** question: a kind the hand already holds four copies of is still
 * reported. That is *karaten* ("empty tenpai"), and Tenhou treats it as tenpai — it counts at the
 * exhaustive draw and it permits riichi. Nothing downstream is harmed: nobody can discard a fifth
 * copy, and a tile you hold four of is one you cannot have discarded, so furiten is unaffected.
 */
export function waits(counts: TileCounts, meldCount = 0): TileKind[] {
  const work = counts;
  const out: TileKind[] = [];
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    work[k]!++;
    if (isComplete(work, meldCount)) out.push(k);
    work[k]!--;
  }
  return out;
}

/** Tenpai = at least one wait, karaten included. */
export function isTenpai(counts: TileCounts, meldCount = 0): boolean {
  const work = counts;
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    work[k]!++;
    const complete = isComplete(work, meldCount);
    work[k]!--;
    if (complete) return true;
  }
  return false;
}
