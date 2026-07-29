/**
 * What the scorer needs to know beyond the tiles themselves.
 *
 * Spec: `docs/04-game-engine.md` §2.1.
 *
 * Two fields the spec lists are deliberately absent. `isRon` is the negation of `isTsumo`, and two
 * booleans that must disagree is a bug waiting to be written; `isMenzen` is derivable from the
 * melds and is derived, so a hand can never claim to be closed while holding a pon.
 */

import { WIND_EAST } from '@contracts/actions.js';
import type { Wind } from '@contracts/actions.js';
import type { TileId, TileKind } from '@contracts/tiles.js';

import { isKanMeld, isOpenMeld } from '../meld.js';
import type { Meld } from '../meld.js';
import type { Block, Decomposition } from '../parse/decompose.js';

export type RiichiKind = 'none' | 'riichi' | 'double';

export interface WinContext {
  isTsumo: boolean;
  seatWind: Wind;
  roundWind: Wind;
  riichi: RiichiKind;
  /** Win within one go-around of riichi with no call intervening. Requires `riichi !== 'none'`. */
  ippatsu: boolean;
  /** Tsumo on the last live-wall tile. */
  isHaitei: boolean;
  /** Ron on the last discard. */
  isHoutei: boolean;
  /** Tsumo on a kan replacement tile. */
  isRinshan: boolean;
  /** Ron robbing a shouminkan. */
  isChankan: boolean;
  /** Dealer wins on the initial deal. */
  isTenhou: boolean;
  /** Non-dealer wins on their first draw, uninterrupted by calls. */
  isChiihou: boolean;
  winningTile: TileId;
  doraIndicators: readonly TileId[];
  /** Revealed to riichi winners only; pass an empty array otherwise. */
  uraIndicators: readonly TileId[];
}

/** The winner is the dealer exactly when their seat wind is East. */
export function isDealerWin(ctx: WinContext): boolean {
  return ctx.seatWind === WIND_EAST;
}

export type WaitType = 'ryanmen' | 'kanchan' | 'penchan' | 'shanpon' | 'tanki';

/**
 * One reading of a won hand: a decomposition **plus** which block the winning tile completed.
 *
 * The second half matters as much as the first. `456m` completed by a 6m off `45m` is a ryanmen
 * worth 0 fu; the same hand completed by a 5m off `46m` is a kanchan worth 2. And a triplet
 * completed by ron is not concealed, which is the whole difference between suuankou and
 * toitoi + sanankou.
 */
export interface Reading {
  decomposition: Decomposition;
  /** Index into `decomposition.blocks`; `-1` for kokushi, whose shape has no blocks. */
  winningBlockIndex: number;
  waitType: WaitType;
}

function waitTypeFor(block: Block, winningKind: TileKind): WaitType | null {
  switch (block.type) {
    case 'pair':
      return block.kind === winningKind ? 'tanki' : null;
    case 'koutsu':
      return block.kind === winningKind ? 'shanpon' : null;
    case 'kantsu':
      // A kan is always declared before the win, so the winning tile never completes one.
      return null;
    case 'shuntsu': {
      const offset = winningKind - block.kind;
      if (offset < 0 || offset > 2) return null;
      if (offset === 1) return 'kanchan';
      const rank = block.kind % 9;
      // 1-2-3 completed by the 3, or 7-8-9 completed by the 7: the only one-sided ends.
      if (offset === 2 && rank === 0) return 'penchan';
      if (offset === 0 && rank === 6) return 'penchan';
      return 'ryanmen';
    }
  }
}

/**
 * Every way the winning tile could have completed this decomposition.
 *
 * A hand can genuinely be read more than one way — `445566m` won on 4m is either the tanki of a
 * pair or the ryanmen end of a run — and the readings score differently, so all of them are
 * returned and the caller picks by payout.
 */
export function readingsOf(decomposition: Decomposition, winningKind: TileKind): Reading[] {
  if (decomposition.form === 'kokushi') {
    return [{ decomposition, winningBlockIndex: -1, waitType: 'tanki' }];
  }

  const out: Reading[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < decomposition.blocks.length; i++) {
    const block = decomposition.blocks[i]!;
    if (block.fromMeld) continue;
    const waitType = waitTypeFor(block, winningKind);
    if (waitType === null) continue;
    // Two identical runs give identical readings; keeping both would only duplicate work.
    const key = `${waitType}:${String(block.kind)}:${block.type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ decomposition, winningBlockIndex: i, waitType });
  }
  return out;
}

/**
 * Is the block concealed for scoring purposes?
 *
 * An ankan is concealed even though it is a declared meld. A triplet completed by **ron** is open
 * even though its tiles were in hand — including when it is the shanpon pair-completion.
 */
export function blockIsConcealed(reading: Reading, index: number, isTsumo: boolean): boolean {
  const block = reading.decomposition.blocks[index];
  if (block === undefined) return false;
  if (block.fromMeld) return !block.open;
  if (!isTsumo && index === reading.winningBlockIndex) return false;
  return true;
}

/** Concealed triplets and kans — the count sanankou and suuankou are about. */
export function concealedTripletCount(reading: Reading, isTsumo: boolean): number {
  let n = 0;
  const blocks = reading.decomposition.blocks;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.type !== 'koutsu' && block.type !== 'kantsu') continue;
    if (blockIsConcealed(reading, i, isTsumo)) n++;
  }
  return n;
}

/** Kans of any form. */
export function kanCount(melds: readonly Meld[]): number {
  return melds.filter(isKanMeld).length;
}

/** A hand is menzen while every meld it holds is an ankan. */
export function isMenzen(melds: readonly Meld[]): boolean {
  return melds.every((meld) => !isOpenMeld(meld));
}
