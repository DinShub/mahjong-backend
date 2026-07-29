/**
 * Fu calculation.
 *
 * Spec: `docs/01-ruleset.md` §11, `docs/04-game-engine.md` §2.2.
 *
 * ```
 * base                     20
 * menzen ron bonus        +10
 * tsumo bonus              +2   (any hand except pinfu)
 * sets                    per the table below
 * value pair               +2   (+4 when one wind is both the seat wind and the round wind)
 * kanchan / penchan / tanki wait  +2
 * ```
 *
 * then rounded up to the next multiple of 10. Three special cases account for most of the bugs
 * people write here:
 *
 * - **Pinfu tsumo is 20 fu.** It falls out of "no tsumo bonus for pinfu" rather than being a case.
 * - **Pinfu ron is 30 fu** (20 + the menzen ron bonus), which also falls out.
 * - **An open hand computing to 20 is 30** (*kuipinfu*), which does not fall out and is applied
 *   after rounding.
 * - **Chiitoitsu is 25 fu flat** — never rounded (25 already is the rounded value) and never given
 *   the tsumo bonus.
 */

import { isYaochuuKind } from '@contracts/tiles.js';

import type { Block } from '../parse/decompose.js';
import { blockIsConcealed } from './context.js';
import type { Reading, WinContext } from './context.js';
import { valuePairFu } from './yaku.js';

export const CHIITOI_FU = 25;
export const BASE_FU = 20;
export const MENZEN_RON_FU = 10;
export const TSUMO_FU = 2;

/** Fu for one triplet or kan. `docs/01-ruleset.md` §11. */
export function setFu(block: Block, concealed: boolean): number {
  const yaochuu = isYaochuuKind(block.kind);
  if (block.type === 'kantsu') {
    if (concealed) return yaochuu ? 32 : 16;
    return yaochuu ? 16 : 8;
  }
  if (block.type === 'koutsu') {
    if (concealed) return yaochuu ? 8 : 4;
    return yaochuu ? 4 : 2;
  }
  return 0;
}

/** +2 for kanchan, penchan or tanki; ryanmen and shanpon are worth nothing. */
export function waitFu(reading: Reading): number {
  switch (reading.waitType) {
    case 'kanchan':
    case 'penchan':
    case 'tanki':
      return 2;
    case 'ryanmen':
    case 'shanpon':
      return 0;
  }
}

export interface FuInput {
  reading: Reading;
  ctx: WinContext;
  isMenzen: boolean;
  /** Whether pinfu applies to this reading — it suppresses the tsumo bonus. */
  isPinfu: boolean;
}

export interface FuBreakdown {
  /** The rounded, floored total — the value that goes into the point formula. */
  fu: number;
  /** Before rounding, for tests and the client's breakdown panel. */
  raw: number;
  parts: { label: string; fu: number }[];
}

/** Fu with an itemised breakdown. `computeFu` is the thin wrapper most callers want. */
export function fuBreakdown(input: FuInput): FuBreakdown {
  const { reading, ctx, isMenzen, isPinfu } = input;
  const form = reading.decomposition.form;

  if (form === 'chiitoi') {
    return { fu: CHIITOI_FU, raw: CHIITOI_FU, parts: [{ label: 'chiitoitsu', fu: CHIITOI_FU }] };
  }
  if (form === 'kokushi') {
    // A yakuman is scored from its base value; fu is never consulted. Report the floor so that
    // anything that does read it gets a sane number rather than 0.
    return { fu: BASE_FU, raw: BASE_FU, parts: [{ label: 'base', fu: BASE_FU }] };
  }

  const parts: { label: string; fu: number }[] = [{ label: 'base', fu: BASE_FU }];
  let raw = BASE_FU;

  if (isMenzen && !ctx.isTsumo) {
    raw += MENZEN_RON_FU;
    parts.push({ label: 'menzen ron', fu: MENZEN_RON_FU });
  }
  if (ctx.isTsumo && !isPinfu) {
    raw += TSUMO_FU;
    parts.push({ label: 'tsumo', fu: TSUMO_FU });
  }

  const blocks = reading.decomposition.blocks;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.type === 'pair') {
      // A double wind pair — one tile that is both the seat wind and the round wind — is worth 4.
      const pairFu = valuePairFu(block.kind, ctx);
      if (pairFu > 0) {
        raw += pairFu;
        parts.push({ label: pairFu === 4 ? 'double wind pair' : 'value pair', fu: pairFu });
      }
      continue;
    }
    const concealed = blockIsConcealed(reading, i, ctx.isTsumo);
    const fu = setFu(block, concealed);
    if (fu > 0) {
      raw += fu;
      parts.push({ label: `${concealed ? 'closed' : 'open'} ${block.type}`, fu });
    }
  }

  const wait = waitFu(reading);
  if (wait > 0) {
    raw += wait;
    parts.push({ label: `${reading.waitType} wait`, fu: wait });
  }

  let fu = Math.ceil(raw / 10) * 10;
  // Kuipinfu: an open hand that computes to the bare 20 is scored as 30.
  if (!isMenzen && fu === BASE_FU) fu = 30;

  return { fu, raw, parts };
}

export function computeFu(input: FuInput): number {
  return fuBreakdown(input).fu;
}
