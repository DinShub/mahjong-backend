/**
 * Melds in engine form.
 *
 * Spec: `docs/03-domain-model.md` §2.
 *
 * The wire carries `MeldWire` (tiles as `TileStr`); the engine carries physical `TileId`s so that
 * red fives and replay fidelity survive. Conversion is one-way lossless engine → wire, and lossy
 * the other way, which is why only the engine → wire direction exists here.
 */

import { kindOf, tileIdToStr } from '@contracts/tiles.js';
import type { MeldType, MeldWire, Seat } from '@contracts/actions.js';
import type { TileId, TileKind } from '@contracts/tiles.js';

export type { MeldType } from '@contracts/actions.js';

export interface Meld {
  type: MeldType;
  /** 3 tiles for chi/pon, 4 for any kan. Ascending, except that `calledIndex` addresses this array. */
  tiles: TileId[];
  /** The tile taken from a discard; `null` for ankan. A shouminkan keeps its original pon call. */
  calledTile: TileId | null;
  /** Whose discard it came from; `null` for ankan. */
  from: Seat | null;
  /** Index within `tiles` of the called tile — drives rotated-tile rendering. */
  calledIndex: number | null;
}

/** Any of the three kan forms. */
export function isKanMeld(meld: Meld): boolean {
  return meld.type === 'ankan' || meld.type === 'daiminkan' || meld.type === 'shouminkan';
}

/**
 * Whether the meld is publicly open.
 *
 * An ankan is a declared meld but keeps the hand closed (menzen), which is why this is not simply
 * "has melds". A shouminkan is open — it was a pon first.
 */
export function isOpenMeld(meld: Meld): boolean {
  return meld.type !== 'ankan';
}

/** The set's kind: the lowest tile for a chi, the repeated tile otherwise. */
export function meldKind(meld: Meld): TileKind {
  if (meld.type === 'chi') {
    let lowest = Number.POSITIVE_INFINITY;
    for (const tile of meld.tiles) lowest = Math.min(lowest, kindOf(tile));
    return lowest;
  }
  return kindOf(meld.tiles[0]!);
}

export function meldToWire(meld: Meld): MeldWire {
  return {
    type: meld.type,
    tiles: meld.tiles.map(tileIdToStr),
    calledTile: meld.calledTile === null ? null : tileIdToStr(meld.calledTile),
    from: meld.from,
    calledIndex: meld.calledIndex,
  };
}
