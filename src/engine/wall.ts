/**
 * Wall construction, dealing and drawing.
 *
 * Spec: `docs/01-ruleset.md` §2, `docs/03-domain-model.md` §§4, 7.
 *
 * The wall is a shuffled permutation of all 136 tiles. Everything else is index arithmetic over it,
 * which means the whole hand is reproducible from `seed + ':' + handIndex` and nothing about the
 * dead wall needs to be stored separately.
 *
 * ```
 *   0 ─────────────────────── 121 │ 122 ─────────── 135
 *   live wall (122 tiles)          │ dead wall (14)
 *   [0..51]  dealt                 │ [122..125] rinshan draws, in order
 *   [52..]   draws                 │ [126,128,130,132,134] dora indicators 1‥5
 *                                  │ [127,129,131,133,135] matching ura indicators
 * ```
 *
 * Each kan moves one tile from the tail of the live wall into the dead wall to keep it at 14. We
 * model that as `liveEnd--`, so total draws in a hand stay at 70 regardless of how many kans are
 * called. The moved tiles are never themselves drawn: four kans is the maximum and the four rinshan
 * slots are pre-allocated, so the replenishment only ever matters for the count.
 */

import {
  DEAD_WALL_SIZE,
  LIVE_WALL_DRAWS,
  MAX_DORA_INDICATORS,
  TILE_COUNT,
} from '@contracts/tiles.js';
import type { Seat } from '@contracts/actions.js';
import type { TileId } from '@contracts/tiles.js';

import { prng, shuffle } from './rng.js';

/** First index of the dead wall within `Wall.tiles`. */
export const DEAD_WALL_START = TILE_COUNT - DEAD_WALL_SIZE; // 122
/** Number of tiles handed out before the first draw: 13 each. */
export const DEALT_TILES = 52;
/** Maximum kans in a hand — the 5th always aborts before it is drawn for. */
export const MAX_RINSHAN_DRAWS = 4;

const INDICATOR_BASE = DEAD_WALL_START + MAX_RINSHAN_DRAWS; // 126

export interface Wall {
  /** The full shuffled 136. Never mutated — every state change is an index move. */
  readonly tiles: readonly TileId[];
  /** Index of the next live draw. */
  drawIndex: number;
  /** Exclusive end of the live wall; decremented once per rinshan draw. */
  liveEnd: number;
  /** 0…4. */
  rinshanDrawn: number;
  /** How many dora indicators are face up: 1 at deal, +1 per kan. */
  doraRevealed: number;
}

/** Deterministically build a wall for one hand. */
export function buildWall(seed: string, handIndex: number): Wall {
  const ids = Array.from({ length: TILE_COUNT }, (_unused, i) => i);
  const tiles = shuffle(ids, prng(`${seed}:${String(handIndex)}`));
  return {
    tiles,
    drawIndex: DEALT_TILES,
    liveEnd: DEAD_WALL_START,
    rinshanDrawn: 0,
    doraRevealed: 1,
  };
}

/** A wall from an explicit tile order — for fixtures that need a known deal. */
export function wallFromTiles(tiles: readonly TileId[]): Wall {
  if (tiles.length !== TILE_COUNT) {
    throw new RangeError(`A wall is ${String(TILE_COUNT)} tiles, got ${String(tiles.length)}`);
  }
  const seen = new Set(tiles);
  if (seen.size !== TILE_COUNT) throw new RangeError('Wall contains duplicate tiles');
  return {
    tiles: tiles.slice(),
    drawIndex: DEALT_TILES,
    liveEnd: DEAD_WALL_START,
    rinshanDrawn: 0,
    doraRevealed: 1,
  };
}

/**
 * The four starting hands, dealt 4-4-4-1 from the dealer.
 *
 * The traditional order is preserved rather than dealing 13 consecutive tiles per seat because
 * replaying an imported log has to reproduce *which* tile went where, not just the multiset.
 * Index of the result is the offset from the dealer, so `hands[0]` is the dealer's.
 */
export function dealHands(wall: Wall): [TileId[], TileId[], TileId[], TileId[]] {
  const hands: [TileId[], TileId[], TileId[], TileId[]] = [[], [], [], []];
  let index = 0;
  for (let round = 0; round < 3; round++) {
    for (let offset = 0; offset < 4; offset++) {
      for (let n = 0; n < 4; n++) hands[offset]!.push(wall.tiles[index++]!);
    }
  }
  for (let offset = 0; offset < 4; offset++) hands[offset]!.push(wall.tiles[index++]!);
  return hands;
}

/** Deal into absolute seats: seat `dealerSeat` gets the dealer's hand. */
export function dealToSeats(
  wall: Wall,
  dealerSeat: Seat,
): [TileId[], TileId[], TileId[], TileId[]] {
  const byOffset = dealHands(wall);
  const bySeat: [TileId[], TileId[], TileId[], TileId[]] = [[], [], [], []];
  for (let offset = 0; offset < 4; offset++) {
    bySeat[(dealerSeat + offset) % 4] = byOffset[offset]!;
  }
  return bySeat;
}

/** Live draws still available. Zero means the next call to draw ends the hand. */
export function liveRemaining(wall: Wall): number {
  return wall.liveEnd - wall.drawIndex;
}

/** Total draws taken so far, live plus rinshan. Reaches {@link LIVE_WALL_DRAWS} at exhaustion. */
export function drawsTaken(wall: Wall): number {
  return wall.drawIndex - DEALT_TILES + wall.rinshanDrawn;
}

/** The last live tile is about to be taken — the tsumo that takes it scores haitei. */
export function isLastDraw(wall: Wall): boolean {
  return liveRemaining(wall) === 1;
}

/** Take the next live tile. Callers must check {@link liveRemaining} first. */
export function drawTile(wall: Wall): TileId {
  if (liveRemaining(wall) <= 0) throw new RangeError('Live wall is empty');
  return wall.tiles[wall.drawIndex++]!;
}

/**
 * Take a replacement tile after a kan.
 *
 * The live wall loses its last tile to the dead wall at the same moment, which is why a hand with
 * kans still ends after exactly 70 draws.
 */
export function drawRinshan(wall: Wall): TileId {
  if (wall.rinshanDrawn >= MAX_RINSHAN_DRAWS) throw new RangeError('No rinshan tiles left');
  const tile = wall.tiles[DEAD_WALL_START + wall.rinshanDrawn]!;
  wall.rinshanDrawn++;
  wall.liveEnd--;
  return tile;
}

/** The revealed dora indicators, in reveal order. */
export function doraIndicators(wall: Wall): TileId[] {
  const out: TileId[] = [];
  for (let n = 0; n < wall.doraRevealed; n++) out.push(wall.tiles[INDICATOR_BASE + n * 2]!);
  return out;
}

/** The matching ura indicators. Never projected to a client except on a riichi win. */
export function uraIndicators(wall: Wall): TileId[] {
  const out: TileId[] = [];
  for (let n = 0; n < wall.doraRevealed; n++) out.push(wall.tiles[INDICATOR_BASE + n * 2 + 1]!);
  return out;
}

/** Flip the next kan dora. Returns the newly revealed indicator. */
export function revealDora(wall: Wall): TileId {
  if (wall.doraRevealed >= MAX_DORA_INDICATORS)
    throw new RangeError('All dora indicators revealed');
  wall.doraRevealed++;
  return wall.tiles[INDICATOR_BASE + (wall.doraRevealed - 1) * 2]!;
}

/** All 14 dead-wall tiles, for invariant checks. */
export function deadWall(wall: Wall): TileId[] {
  return wall.tiles.slice(DEAD_WALL_START);
}

/** Tiles that will never be seen this hand — the live wall's unreachable tail plus unused dead wall. */
export function assertWallAccounting(wall: Wall): void {
  const remaining = liveRemaining(wall);
  if (remaining < 0) throw new Error('Live wall over-drawn');
  if (drawsTaken(wall) + remaining !== LIVE_WALL_DRAWS) {
    throw new Error(
      `Wall accounting broken: ${String(drawsTaken(wall))} taken + ${String(remaining)} remaining !== ${String(LIVE_WALL_DRAWS)}`,
    );
  }
}
