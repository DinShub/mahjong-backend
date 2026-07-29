/**
 * Engine-side tile helpers.
 *
 * Spec: `docs/04-game-engine.md` §1, `docs/03-domain-model.md` §1.
 *
 * The encoding itself lives in `contracts/tiles.ts` because the wire needs it too. This module
 * re-exports it so engine code has one import for tiles, and adds the operations only the engine
 * performs: ordering physical tiles, counting dora, resolving a wire string against a real hand.
 */

export * from '@contracts/tiles.js';

import {
  COPIES_PER_KIND,
  RED_TILE_IDS,
  doraFromIndicator,
  isRedTileId,
  kindOf,
  tileStrToKind,
} from '@contracts/tiles.js';
import type { TileId, TileKind, TileStr } from '@contracts/tiles.js';

/** Ascending by kind, then by copy — i.e. plain `TileId` order, which puts the red five first. */
export function compareTileId(a: TileId, b: TileId): number {
  return a - b;
}

/** A sorted copy. Hands are kept in this order everywhere so rendering and diffing are stable. */
export function sortTiles(tiles: readonly TileId[]): TileId[] {
  return tiles.slice().sort(compareTileId);
}

/** Every physical copy of `kind`, ascending. */
export function copiesOf(kind: TileKind): TileId[] {
  const base = kind * COPIES_PER_KIND;
  return [base, base + 1, base + 2, base + 3];
}

/** How many of `tiles` are red fives — each is +1 han of dora. */
export function countRedFives(tiles: Iterable<TileId>): number {
  let n = 0;
  for (const tile of tiles) if (isRedTileId(tile)) n++;
  return n;
}

/**
 * Dora han contributed by `tiles` for the given indicators.
 *
 * Counts one han per matching tile per indicator — four indicators pointing at 5m and four 5m in
 * hand is 16 han, which is correct and does happen. Red fives are **not** counted here; they are a
 * separate term ({@link countRedFives}) because an indicator never produces them.
 */
export function countDora(tiles: readonly TileId[], indicators: readonly TileId[]): number {
  if (indicators.length === 0) return 0;
  const wanted = indicators.map(doraFromIndicator);
  let n = 0;
  for (const tile of tiles) {
    const kind = kindOf(tile);
    for (const doraKind of wanted) if (kind === doraKind) n++;
  }
  return n;
}

/**
 * Which physical copy in `pool` a player meant by the wire string `value`.
 *
 * `TileStr → TileId` is ambiguous by construction (`"5m"` names three copies), so this resolves it
 * against tiles the player actually holds. `"0m"` demands the red instance; `"5m"` prefers a
 * non-red copy so that a player asking for a plain five is never charged a red one, and falls back
 * to the red only when it is the sole copy left. Returns `null` when the player holds none.
 */
export function resolveTileStr(value: TileStr, pool: readonly TileId[]): TileId | null {
  const kind = tileStrToKind(value);
  const wantRed = value.charCodeAt(0) === 48; /* '0' */
  let redFallback: TileId | null = null;
  for (const tile of pool) {
    if (kindOf(tile) !== kind) continue;
    const red = isRedTileId(tile);
    if (wantRed) {
      if (red) return tile;
      continue;
    }
    if (!red) return tile;
    redFallback ??= tile;
  }
  return wantRed ? null : redFallback;
}

/** The red copy of a kind, or `null` if that kind has none. */
export function redCopyOf(kind: TileKind): TileId | null {
  for (const id of RED_TILE_IDS) if (kindOf(id) === kind) return id;
  return null;
}
