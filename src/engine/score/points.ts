/**
 * han + fu → payments.
 *
 * Spec: `docs/01-ruleset.md` §12.
 *
 * Implemented as the formula with a mangan cap, **not** as a lookup table. Lookup tables in mahjong
 * implementations are where the transcription typos live; `points.spec.ts` verifies this against a
 * table instead, which is the direction that catches errors rather than enshrining them.
 */

import type { LimitName, RuleConfig } from '@contracts/actions.js';

export interface Payments {
  /** Ron: the discarder pays this. */
  fromDiscarder?: number;
  /** Tsumo, non-dealer winner: the dealer pays this. */
  fromDealer?: number;
  /** Tsumo: each non-dealer opponent pays this (all three when the dealer wins). */
  fromEach?: number;
  /** Sum of the above — the winner's gain before honba and riichi sticks. */
  total: number;
  limitName: LimitName | null;
}

/** Base value of one yakuman. */
export const YAKUMAN_BASE = 8000;
/** The cap the han/fu formula runs into. */
export const MANGAN_BASE = 2000;

function roundUp100(value: number): number {
  return Math.ceil(value / 100) * 100;
}

export interface BaseValue {
  base: number;
  limitName: LimitName | null;
}

/**
 * The "base points" the payment multipliers apply to.
 *
 * Below 5 han this is `fu × 2^(2+han)`, capped at 2000 — which is how 4 han 40 fu and 3 han 70 fu
 * become mangan without a special case, while 4 han 30 fu (1920) and 3 han 60 fu (1920) stay just
 * under it. Kiriage mangan would round those two up; it is disabled by default.
 */
export function basePoints(han: number, fu: number, rules: RuleConfig): BaseValue {
  if (han <= 0) throw new RangeError(`A scored hand has at least 1 han, got ${String(han)}`);
  if (han >= 13) {
    return rules.kazoeYakuman
      ? { base: YAKUMAN_BASE, limitName: 'kazoe_yakuman' }
      : { base: 6000, limitName: 'sanbaiman' };
  }
  if (han >= 11) return { base: 6000, limitName: 'sanbaiman' };
  if (han >= 8) return { base: 4000, limitName: 'baiman' };
  if (han >= 6) return { base: 3000, limitName: 'haneman' };
  if (han === 5) return { base: MANGAN_BASE, limitName: 'mangan' };

  const raw = fu * Math.pow(2, 2 + han);
  if (raw >= MANGAN_BASE) return { base: MANGAN_BASE, limitName: 'mangan' };
  if (rules.kiriageMangan && ((han === 4 && fu === 30) || (han === 3 && fu === 60))) {
    return { base: MANGAN_BASE, limitName: 'mangan' };
  }
  return { base: raw, limitName: null };
}

/** Base value of a true yakuman hand. Double yakuman are off, so `count` is the number of distinct ones. */
export function yakumanBase(count: number): number {
  if (count < 1) throw new RangeError('A yakuman hand has at least one yakuman');
  return YAKUMAN_BASE * count;
}

/**
 * Split a base value into who pays what.
 *
 * Every individual payment is rounded up to the nearest 100 *before* summing — a non-dealer tsumo
 * at 1920 base is 1000/2000, not 3840 rounded once.
 */
export function paymentsFrom(
  base: number,
  isDealer: boolean,
  isTsumo: boolean,
  limitName: LimitName | null,
): Payments {
  if (!isTsumo) {
    const fromDiscarder = roundUp100(base * (isDealer ? 6 : 4));
    return { fromDiscarder, total: fromDiscarder, limitName };
  }
  if (isDealer) {
    const fromEach = roundUp100(base * 2);
    return { fromEach, total: fromEach * 3, limitName };
  }
  const fromDealer = roundUp100(base * 2);
  const fromEach = roundUp100(base);
  return { fromDealer, fromEach, total: fromDealer + fromEach * 2, limitName };
}

/** `points(han, fu, isDealer, isTsumo)` — the entry point of `docs/04-game-engine.md` §2.3. */
export function points(
  han: number,
  fu: number,
  isDealer: boolean,
  isTsumo: boolean,
  rules: RuleConfig,
): Payments {
  const { base, limitName } = basePoints(han, fu, rules);
  return paymentsFrom(base, isDealer, isTsumo, limitName);
}

/** Payments for a true yakuman, worth `count` × 8000 base. */
export function yakumanPoints(count: number, isDealer: boolean, isTsumo: boolean): Payments {
  return paymentsFrom(yakumanBase(count), isDealer, isTsumo, 'yakuman');
}
