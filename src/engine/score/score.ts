/**
 * "Score this win" — the top-level entry point.
 *
 * Spec: `docs/04-game-engine.md` §§1.3, 2; `docs/01-ruleset.md` §§9, 11, 12.
 *
 * The hand is read every way it can be read, each reading is scored in full, and the **highest
 * payout** wins. Not the highest han and not the highest fu: `2 han 110 fu` beats `3 han 30 fu`,
 * and picking by han would quietly underpay. Ties are broken on han, which only matters for how
 * the win is displayed.
 */

import { STANDARD_RULES } from '@contracts/actions.js';
import type { LimitName, RuleConfig, Seat, YakuId, YakuValue } from '@contracts/actions.js';
import type { TileId } from '@contracts/tiles.js';

import type { Meld } from '../meld.js';
import { toCounts } from '../parse/counts.js';
import { decompose } from '../parse/decompose.js';
import { countDora, countRedFives } from '../tiles.js';
import { isMenzen as isMenzenWith, readingsOf } from './context.js';
import type { Reading, WinContext } from './context.js';
import { computeFu } from './fu.js';
import { points, yakumanPoints } from './points.js';
import type { Payments } from './points.js';
import { detectYaku, detectYakuman, isPinfu } from './yaku.js';
import type { YakuInput } from './yaku.js';

export interface WinningHand {
  /** Concealed tiles **including** the winning tile. */
  concealed: readonly TileId[];
  melds: readonly Meld[];
}

export interface ScoreResult {
  yaku: YakuValue[];
  /** Non-empty for a true yakuman; ordinary yaku and dora are then not scored at all. */
  yakuman: YakuId[];
  /** For a true yakuman, `13 × yakumanCount` — a display value, not an input to the payout. */
  han: number;
  /** `0` for a true yakuman, which is scored from its base value. */
  fu: number;
  dora: number;
  uraDora: number;
  redDora: number;
  limitName: LimitName | null;
  payments: Payments;
  /** Total gained from the other seats, before honba and riichi sticks. */
  points: number;
  /** Which reading of the hand produced this score. */
  reading: Reading;
}

function candidateScore(
  ctx: WinContext,
  rules: RuleConfig,
  reading: Reading,
  allTiles: readonly TileId[],
  input: YakuInput,
): ScoreResult | null {
  const isDealer = ctx.seatWind === 0;

  const yakuman = detectYakuman(input);
  if (yakuman.length > 0) {
    const payments = yakumanPoints(yakuman.length, isDealer, ctx.isTsumo);
    return {
      yaku: [],
      yakuman,
      han: 13 * yakuman.length,
      fu: 0,
      dora: 0,
      uraDora: 0,
      redDora: 0,
      limitName: 'yakuman',
      payments,
      points: payments.total,
      reading,
    };
  }

  const yaku = detectYaku(input);
  if (yaku.length === 0) return null; // No yaku is not a win, whatever the dora count.

  const yakuHan = yaku.reduce((sum, y) => sum + y.han, 0);
  const dora = countDora(allTiles, ctx.doraIndicators);
  const uraDora = ctx.riichi === 'none' ? 0 : countDora(allTiles, ctx.uraIndicators);
  const redDora = countRedFives(allTiles);
  const han = yakuHan + dora + uraDora + redDora;

  const fu = computeFu({
    reading,
    ctx,
    isMenzen: input.isMenzen,
    isPinfu: yaku.some((y) => y.name === 'pinfu'),
  });

  const payments = points(han, fu, isDealer, ctx.isTsumo, rules);
  return {
    yaku,
    yakuman: [],
    han,
    fu,
    dora,
    uraDora,
    redDora,
    limitName: payments.limitName,
    payments,
    points: payments.total,
    reading,
  };
}

/**
 * Which of two readings of the same hand is the one to report.
 *
 * Payout first — that is the only thing a player actually receives, and it is why the choice is
 * not made on han (`2 han 110 fu` beats `3 han 30 fu`). Han and then fu break the tie, and above a
 * limit that tie is the common case: once both readings cap at mangan the payouts are equal by
 * construction, and the hand should still be *displayed* as the best reading of itself. Tenhou
 * shows the higher fu there, and the conformance corpus is unambiguous about it — four hands in
 * 12 000 differ on nothing else.
 */
function isBetter(candidate: ScoreResult, best: ScoreResult): boolean {
  if (candidate.points !== best.points) return candidate.points > best.points;
  if (candidate.han !== best.han) return candidate.han > best.han;
  return candidate.fu > best.fu;
}

/**
 * Score a winning hand, or `null` if it is not one.
 *
 * `null` covers both "the shape does not complete" and "the shape completes but has no yaku". The
 * second is why `legalActions()` calls this before offering ron or tsumo: a yakuless hand is not
 * merely worth zero, it is not a legal win.
 */
export function scoreWin(
  hand: WinningHand,
  ctx: WinContext,
  rules: RuleConfig = STANDARD_RULES,
): ScoreResult | null {
  const counts = toCounts(hand.concealed);
  const decompositions = decompose(counts, hand.melds);
  if (decompositions.length === 0) return null;

  const allTiles = [...hand.concealed, ...hand.melds.flatMap((meld) => meld.tiles)];
  const allCounts = toCounts(allTiles);
  const isMenzen = isMenzenWith(hand.melds);
  const winningKind = ctx.winningTile >> 2;

  let best: ScoreResult | null = null;
  for (const decomposition of decompositions) {
    for (const reading of readingsOf(decomposition, winningKind)) {
      const input: YakuInput = {
        reading,
        ctx,
        rules,
        melds: hand.melds,
        isMenzen,
        allCounts,
      };
      const scored = candidateScore(ctx, rules, reading, allTiles, input);
      if (scored === null) continue;
      if (best === null || isBetter(scored, best)) best = scored;
    }
  }
  return best;
}

/** Would this hand be a legal win? Used by `legalActions()` to suppress yakuless ron/tsumo. */
export function canWin(
  hand: WinningHand,
  ctx: WinContext,
  rules: RuleConfig = STANDARD_RULES,
): boolean {
  return scoreWin(hand, ctx, rules) !== null;
}

/** Exposed so tests can assert pinfu directly rather than inferring it from a fu total. */
export { isPinfu };

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------

/** Who, if anyone, is liable for a winner's hand under sekinin barai. */
export interface Liability {
  seat: Seat;
  /** The call that handed over the third dragon or the fourth wind. */
  reason: 'daisangen' | 'daisuushii';
}

export interface WinnerEntry {
  seat: Seat;
  /** The discarder; `=== seat` for tsumo. */
  from: Seat;
  result: ScoreResult;
  liability?: Liability | null;
}

export interface AgariSettlement {
  /** Transfers between seats. Always sums to zero. */
  transfers: [number, number, number, number];
  /** Riichi sticks collected off the table, per seat. */
  sticksAwarded: [number, number, number, number];
  /** `transfers + sticksAwarded` — what each seat's score actually changes by. */
  scoreDeltas: [number, number, number, number];
  /** Per winner, in the same order as `winners`: total gained including honba and sticks. */
  winnerTotals: number[];
}

const HONBA_RON = 300;
const HONBA_TSUMO_EACH = 100;

/**
 * Distribute the payments for one agari, honba and riichi sticks included.
 *
 * Two rules make this more than addition:
 *
 * - **Double ron head bump.** Both winners are paid in full by the discarder, but the honba bonus
 *   and every riichi stick on the table go only to the winner closest to the discarder in turn
 *   order.
 * - **Sekinin barai.** The liable player pays the whole hand on tsumo and half on ron; when they
 *   are also the discarder they simply pay all of it.
 */
export function settleAgari(params: {
  winners: readonly WinnerEntry[];
  dealerSeat: Seat;
  honba: number;
  riichiSticks: number;
}): AgariSettlement {
  const { winners, honba, riichiSticks } = params;
  if (winners.length === 0) throw new RangeError('An agari has at least one winner');

  const transfers: [number, number, number, number] = [0, 0, 0, 0];
  const sticksAwarded: [number, number, number, number] = [0, 0, 0, 0];
  const winnerTotals: number[] = [];

  const headBump = closestToDiscarder(winners);

  for (const entry of winners) {
    const { seat, from, result, liability } = entry;
    const isTsumo = from === seat;
    const pay = (payer: Seat, amount: number): void => {
      transfers[payer] -= amount;
      transfers[seat] += amount;
    };

    let gained = 0;
    const liable = liability?.seat ?? null;

    if (isTsumo) {
      if (liable !== null) {
        pay(liable, result.points);
        gained += result.points;
      } else {
        for (const other of [0, 1, 2, 3] as Seat[]) {
          if (other === seat) continue;
          const amount = amountFromSeat(result.payments, other, params.dealerSeat, seat);
          pay(other, amount);
          gained += amount;
        }
      }
      if (honba > 0) {
        for (const other of [0, 1, 2, 3] as Seat[]) {
          if (other === seat) continue;
          const bonus = HONBA_TSUMO_EACH * honba;
          pay(liable ?? other, bonus);
          gained += bonus;
        }
      }
    } else {
      const total = result.payments.fromDiscarder ?? result.points;
      if (liable !== null && liable !== from) {
        // Half each, and the discarder covers the odd 100 so the transfer stays whole.
        const liableShare = Math.ceil(total / 2 / 100) * 100;
        pay(liable, liableShare);
        pay(from, total - liableShare);
      } else {
        pay(from, total);
      }
      gained += total;
      if (honba > 0 && seat === headBump) {
        const bonus = HONBA_RON * honba;
        pay(from, bonus);
        gained += bonus;
      }
    }

    if (seat === headBump && riichiSticks > 0) {
      sticksAwarded[seat] += riichiSticks * 1000;
      gained += riichiSticks * 1000;
    }

    winnerTotals.push(gained);
  }

  const scoreDeltas: [number, number, number, number] = [0, 1, 2, 3].map(
    (i) => transfers[i]! + sticksAwarded[i]!,
  ) as [number, number, number, number];

  return { transfers, sticksAwarded, scoreDeltas, winnerTotals };
}

/**
 * The winner who takes the extras: the one reached first going counter-clockwise from the
 * discarder. For a tsumo there is only one winner and it is them.
 */
function closestToDiscarder(winners: readonly WinnerEntry[]): Seat {
  const first = winners[0]!;
  if (winners.length === 1) return first.seat;
  const discarder = first.from;
  let best = first.seat;
  let bestDistance = 4;
  for (const entry of winners) {
    const distance = (entry.seat - discarder + 4) % 4;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = entry.seat;
    }
  }
  return best;
}

function amountFromSeat(
  payments: Payments,
  payer: Seat,
  dealerSeat: Seat,
  winnerSeat: Seat,
): number {
  const winnerIsDealer = winnerSeat === dealerSeat;
  if (winnerIsDealer) return payments.fromEach ?? 0;
  return payer === dealerSeat ? (payments.fromDealer ?? 0) : (payments.fromEach ?? 0);
}
