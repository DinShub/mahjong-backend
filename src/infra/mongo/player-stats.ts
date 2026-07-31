/**
 * The incremental half of the stats pipeline.
 *
 * Spec: `docs/09-database.md` → *"Stats pipeline"*, path 1: *"at game end, `$inc` the affected
 * counters in `playerStats`. O(1), inside the game-end transaction."* Derived rates are stored
 * rather than computed on read, and recomputed by whichever path ran — so they are applied here,
 * once, from the counters that have just moved.
 *
 * The counters come from `games.hands[]` and nothing else. That is the property `docs/09` asks for
 * — *"computing a player's stats never requires reading the event log"* — and it is what lets M5's
 * recompute job rebuild the same numbers from the same source.
 *
 * Both repository implementations call {@link applyStatsDelta}; the arithmetic must not exist
 * twice.
 */

import type {
  GameHandRecord,
  GameRecord,
  PlayerStatsRecord,
  StatsDelta,
} from './records.js';
import type { GameLength, Placement, Seat } from '@contracts/actions.js';

export function emptyStats(userId: string, now: Date): PlayerStatsRecord {
  return {
    userId,
    scope: 'lifetime',
    seasonId: null,
    games: 0,
    hanchan: 0,
    tonpuusen: 0,
    placements: [0, 0, 0, 0],
    avgPlacement: 0,
    totalNetScore: 0,
    busts: 0,
    hands: 0,
    wins: 0,
    winRate: 0,
    dealIns: 0,
    dealInRate: 0,
    tsumoWins: 0,
    riichiDeclared: 0,
    riichiRate: 0,
    riichiWinRate: 0,
    callRate: 0,
    tenpaiAtDraw: 0,
    drawsPlayed: 0,
    avgWinPoints: 0,
    avgDealInPoints: 0,
    avgWinTurn: 0,
    yakuCounts: {},
    yakumanCount: 0,
    updatedAt: now,
  };
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

/**
 * Fold one finished game into a player's lifetime counters.
 *
 * Pure: it takes the stored record (or `null` for a player's first game) and returns the next one,
 * so a transaction can compute the new document and write it in a single operation, and a test can
 * check the arithmetic without a database.
 *
 * `avgWinPoints`, `avgDealInPoints` and `avgWinTurn` are stored averages over counters that are
 * also stored, so they are re-derived from running totals rather than averaged-into — averaging an
 * average is how these drift.
 */
export function applyStatsDelta(
  existing: PlayerStatsRecord | null,
  delta: StatsDelta,
  now: Date,
): PlayerStatsRecord {
  const base = existing ?? emptyStats(delta.userId, now);

  // Running totals behind the stored averages. Recovered by multiplying the previous average by
  // the previous count, which is exact because both are stored.
  const winPointsTotal = base.avgWinPoints * base.wins + delta.winPoints;
  const dealInPointsTotal = base.avgDealInPoints * base.dealIns + delta.dealInPoints;
  const winTurnTotal = base.avgWinTurn * base.wins + delta.winTurns;

  const placements: [number, number, number, number] = [...base.placements];
  const placeIndex = delta.place - 1;
  placements[placeIndex] = (placements[placeIndex] ?? 0) + 1;

  const games = base.games + 1;
  const hands = base.hands + delta.hands;
  const wins = base.wins + delta.wins;
  const dealIns = base.dealIns + delta.dealIns;
  const riichiDeclared = base.riichiDeclared + delta.riichiDeclared;
  const riichiWins = base.riichiWinRate * base.riichiDeclared + delta.riichiWins;
  const handsWithCall = base.callRate * base.hands + delta.handsWithCall;

  const yakuCounts = { ...base.yakuCounts };
  for (const [id, count] of Object.entries(delta.yakuCounts)) {
    yakuCounts[id] = (yakuCounts[id] ?? 0) + count;
  }

  const placementTotal = placements.reduce((sum, count, index) => sum + count * (index + 1), 0);

  return {
    ...base,
    games,
    hanchan: base.hanchan + (delta.length === 'hanchan' ? 1 : 0),
    tonpuusen: base.tonpuusen + (delta.length === 'tonpuusen' ? 1 : 0),
    placements,
    avgPlacement: ratio(placementTotal, games),
    totalNetScore: base.totalNetScore + delta.netScore,
    busts: base.busts + (delta.bust ? 1 : 0),
    hands,
    wins,
    winRate: ratio(wins, hands),
    dealIns,
    dealInRate: ratio(dealIns, hands),
    tsumoWins: base.tsumoWins + delta.tsumoWins,
    riichiDeclared,
    riichiRate: ratio(riichiDeclared, hands),
    riichiWinRate: ratio(riichiWins, riichiDeclared),
    callRate: ratio(handsWithCall, hands),
    tenpaiAtDraw: base.tenpaiAtDraw + delta.tenpaiAtDraw,
    drawsPlayed: base.drawsPlayed + delta.drawsPlayed,
    avgWinPoints: ratio(winPointsTotal, wins),
    avgDealInPoints: ratio(dealInPointsTotal, dealIns),
    avgWinTurn: ratio(winTurnTotal, wins),
    yakuCounts,
    yakumanCount: base.yakumanCount + delta.yakumanCount,
    updatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Deriving the deltas from a finished game
// ---------------------------------------------------------------------------

export interface StatsSource {
  length: GameLength;
  hands: readonly GameHandRecord[];
  placements: readonly Placement[];
  /** Index === seat; `null` for a bot, which has no lifetime stats to update. */
  userIds: readonly (string | null)[];
}

function emptyDelta(userId: string, length: GameLength, place: 1 | 2 | 3 | 4): StatsDelta {
  return {
    userId,
    length,
    place,
    netScore: 0,
    bust: false,
    hands: 0,
    wins: 0,
    dealIns: 0,
    tsumoWins: 0,
    riichiDeclared: 0,
    riichiWins: 0,
    handsWithCall: 0,
    tenpaiAtDraw: 0,
    drawsPlayed: 0,
    winPoints: 0,
    dealInPoints: 0,
    winTurns: 0,
    yakuCounts: {},
    yakumanCount: 0,
  };
}

/**
 * One delta per human seat, read off the game summary.
 *
 * A bot seat produces nothing: `docs/09-database.md` gives `playerStats` a `userId` and bots have
 * none. Whether a *human's* game against bots counts is open decision 5 in `tasks/backlog.md`,
 * whose default — *"Yes, with a UI filter; never toward rating"* — is what this implements.
 */
export function deriveStatsDeltas(source: StatsSource): StatsDelta[] {
  const deltas = new Map<Seat, StatsDelta>();
  for (const placement of source.placements) {
    const userId = source.userIds[placement.seat];
    if (userId == null) continue;
    const delta = emptyDelta(userId, source.length, placement.place);
    delta.netScore = placement.netScore;
    delta.bust = placement.finalScore < 0;
    deltas.set(placement.seat, delta);
  }

  for (const hand of source.hands) {
    for (const [seat, delta] of deltas) {
      delta.hands += 1;
      if (hand.riichi.includes(seat)) delta.riichiDeclared += 1;
      if (hand.called.includes(seat)) delta.handsWithCall += 1;

      if (hand.result === 'ryuukyoku') {
        // Only an exhaustive draw reveals tenpai; the abortive ones end before anyone declares.
        if (hand.ryuukyokuReason === 'exhaustive') {
          delta.drawsPlayed += 1;
          if (hand.tenpaiAtDraw?.[seat] === true) delta.tenpaiAtDraw += 1;
        }
        continue;
      }

      const win = hand.winners?.find((winner) => winner.seat === seat);
      if (win !== undefined) {
        delta.wins += 1;
        delta.winPoints += win.points;
        delta.winTurns += hand.turns;
        if (win.from === seat) delta.tsumoWins += 1;
        if (hand.riichi.includes(seat)) delta.riichiWins += 1;
        for (const yaku of win.yaku) {
          delta.yakuCounts[yaku.id] = (delta.yakuCounts[yaku.id] ?? 0) + 1;
        }
        for (const yakuman of win.yakuman) {
          delta.yakuCounts[yakuman] = (delta.yakuCounts[yakuman] ?? 0) + 1;
        }
        delta.yakumanCount += win.yakuman.length > 0 ? 1 : 0;
      }

      // Dealing in is being named as the source of someone else's ron. A tsumo has `from === seat`
      // for the winner, so the guard is what keeps a self-draw off everyone's deal-in count.
      const dealtInto = hand.winners?.some(
        (winner) => winner.from === seat && winner.seat !== seat,
      );
      if (dealtInto === true) {
        delta.dealIns += 1;
        delta.dealInPoints += hand
          .winners!.filter((winner) => winner.from === seat && winner.seat !== seat)
          .reduce((sum, winner) => sum + winner.points, 0);
      }
    }
  }

  return [...deltas.values()];
}

// ---------------------------------------------------------------------------
// The cold path: rebuilding from `games.hands[]`
// ---------------------------------------------------------------------------

/**
 * The stats input a finished game carries, or `null` if it is not one.
 *
 * The placements are reassembled from `games.players[]` rather than stored twice: `finalise()`
 * writes them there, and a second copy is a second thing to keep in step.
 */
export function statsSourceOf(game: GameRecord): StatsSource | null {
  if (game.status !== 'finished') return null;

  const placements: Placement[] = [];
  for (const [seat, player] of game.players.entries()) {
    if (player.placement === null || player.finalScore === null || player.netScore === null) {
      return null;
    }
    placements.push({
      seat: seat as Seat,
      place: player.placement,
      finalScore: player.finalScore,
      netScore: player.netScore,
    });
  }

  return {
    length: game.length,
    hands: game.hands,
    placements,
    userIds: game.players.map((player) => player.userId),
  };
}

/**
 * Rebuild one player's lifetime stats from their finished games.
 *
 * `docs/09-database.md` → *"Stats pipeline"*, path 2: *"an offline job that rebuilds a user's
 * `playerStats` from scratch by aggregating `games.hands[]`."*
 *
 * **It shares every line of arithmetic with the hot path.** `deriveStatsDeltas` and
 * `applyStatsDelta` are the same functions the game-end transaction calls, applied to the same
 * source, so a divergence between the two paths can only ever mean *the data changed* — a lost
 * write, a hand appended after finalisation, a bug already fixed — and never *the two
 * implementations disagree*, because there is only one. Two recompute paths that agreed by
 * construction rather than by identity would make the nightly check a test of the check.
 *
 * Order-independent: `applyStatsDelta` recovers its running totals from the stored averages and
 * counts, so games may arrive newest-first (which is how the index reads them) without changing the
 * result.
 */
export function recomputeStats(
  userId: string,
  games: readonly GameRecord[],
  now: Date,
): PlayerStatsRecord {
  let stats: PlayerStatsRecord | null = null;
  for (const game of games) {
    const source = statsSourceOf(game);
    if (source === null) continue;
    const delta = deriveStatsDeltas(source).find((entry) => entry.userId === userId);
    if (delta === undefined) continue;
    stats = applyStatsDelta(stats, delta, now);
  }
  return stats ?? emptyStats(userId, now);
}

// ---------------------------------------------------------------------------
// The consistency check
// ---------------------------------------------------------------------------

export interface StatsDivergence {
  field: string;
  stored: number;
  recomputed: number;
}

/**
 * How close two stored rates must be to count as agreeing.
 *
 * The incremental path reaches a rate by a different sequence of floating-point operations from the
 * recompute path — same arithmetic, different order — so exact equality would alarm on the last
 * bit. Counters are integers and are compared exactly; only the derived rates get the tolerance.
 */
const RATE_TOLERANCE = 1e-9;

const RATE_FIELDS = new Set([
  'avgPlacement',
  'winRate',
  'dealInRate',
  'riichiRate',
  'riichiWinRate',
  'callRate',
  'avgWinPoints',
  'avgDealInPoints',
  'avgWinTurn',
]);

/**
 * Compare a stored `playerStats` document against a rebuild of it.
 *
 * `docs/09-database.md`: *"Divergence between the two is logged as an alert."* An empty array means
 * the two paths agree; anything else is the alert's payload, named field by field so the log says
 * *what* drifted rather than that something did.
 *
 * `updatedAt` is not compared — the recompute stamps its own, and a timestamp that differs is the
 * point of it rather than a fault.
 */
export function compareStats(
  stored: PlayerStatsRecord | null,
  recomputed: PlayerStatsRecord,
): StatsDivergence[] {
  const divergences: StatsDivergence[] = [];
  const push = (field: string, a: number, b: number): void => {
    const tolerance = RATE_FIELDS.has(field) ? RATE_TOLERANCE : 0;
    if (Math.abs(a - b) > tolerance) divergences.push({ field, stored: a, recomputed: b });
  };

  if (stored === null) {
    // No document at all is a divergence only if the rebuild found something to store.
    if (recomputed.games > 0) {
      divergences.push({ field: 'games', stored: 0, recomputed: recomputed.games });
    }
    return divergences;
  }

  for (const [field, value] of Object.entries(recomputed)) {
    if (typeof value !== 'number') continue;
    push(field, (stored as unknown as Record<string, number>)[field] ?? 0, value);
  }

  for (const [index, count] of recomputed.placements.entries()) {
    push(`placements[${String(index)}]`, stored.placements[index] ?? 0, count);
  }

  const yakuIds = new Set([
    ...Object.keys(stored.yakuCounts),
    ...Object.keys(recomputed.yakuCounts),
  ]);
  for (const id of yakuIds) {
    push(`yakuCounts.${id}`, stored.yakuCounts[id] ?? 0, recomputed.yakuCounts[id] ?? 0);
  }

  return divergences;
}
