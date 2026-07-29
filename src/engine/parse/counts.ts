/**
 * `TileCounts` — the analysis form.
 *
 * Spec: `docs/04-game-engine.md` §1.1.
 *
 * A `Uint8Array(34)`. Every parsing routine consumes this, and every parsing routine mutates it in
 * place and restores it rather than allocating: hand analysis runs in the hot path of bot search,
 * and allocation is what kills it. Callers own the array; nothing here retains a reference.
 *
 * Red-five information is deliberately absent — a red 5m is just kind 4 — and is re-applied only
 * when counting dora.
 */

import { TILE_KIND_COUNT, kindOf } from '@contracts/tiles.js';
import type { TileId, TileKind } from '@contracts/tiles.js';

export type TileCounts = Uint8Array;

export function emptyCounts(): TileCounts {
  return new Uint8Array(TILE_KIND_COUNT);
}

/** Count physical tiles by face. */
export function toCounts(tiles: Iterable<TileId>): TileCounts {
  const counts = emptyCounts();
  for (const tile of tiles) counts[kindOf(tile)]!++;
  return counts;
}

/** Count faces directly — for fixtures and probes that never had physical tiles. */
export function countsOfKinds(kinds: Iterable<TileKind>): TileCounts {
  const counts = emptyCounts();
  for (const kind of kinds) counts[kind]!++;
  return counts;
}

export function cloneCounts(counts: TileCounts): TileCounts {
  return Uint8Array.from(counts);
}

/** Total tiles represented. */
export function countsTotal(counts: TileCounts): number {
  let total = 0;
  for (let k = 0; k < TILE_KIND_COUNT; k++) total += counts[k]!;
  return total;
}

/** How many different faces are present — the term chiitoitsu shanten needs. */
export function distinctKinds(counts: TileCounts): number {
  let n = 0;
  for (let k = 0; k < TILE_KIND_COUNT; k++) if (counts[k]! > 0) n++;
  return n;
}

/** The faces present, ascending. */
export function presentKinds(counts: TileCounts): TileKind[] {
  const kinds: TileKind[] = [];
  for (let k = 0; k < TILE_KIND_COUNT; k++) if (counts[k]! > 0) kinds.push(k);
  return kinds;
}

/** Expand back to a flat list of faces, ascending, with duplicates. */
export function countsToKinds(counts: TileCounts): TileKind[] {
  const kinds: TileKind[] = [];
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    for (let i = 0; i < counts[k]!; i++) kinds.push(k);
  }
  return kinds;
}

export function countsEqual(a: TileCounts, b: TileCounts): boolean {
  for (let k = 0; k < TILE_KIND_COUNT; k++) if (a[k] !== b[k]) return false;
  return true;
}
