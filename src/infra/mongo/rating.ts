/**
 * Glicko-2, adapted to a 4-player free-for-all.
 *
 * Spec: `docs/09-database.md` → `ratings`:
 *
 * > Glicko-2 adapted to 4-player free-for-all by decomposing each game into the 6 pairwise outcomes
 * > (1st beats 2nd/3rd/4th, etc.), each with weight 1/3, plus a margin term from `netScore`.
 *
 * and, above it, the reason this runs at all in v1:
 *
 * > v1 **computes and stores** a rating after every game but does not surface it … Doing the
 * > computation from day one means that when ranked play launches there is real history to seed it
 * > with, instead of everyone starting from zero.
 *
 * Nothing here reaches a client. `contracts/stats.ts` has no rating field, deliberately, and the
 * profile page cannot render a number it is never sent.
 *
 * **Why the weights are 1/3.** A hanchan gives each player three opponents, so scoring it as three
 * independent games would move a rating three times as far as one head-to-head result — and a
 * 4-player game is *one* observation, not three. Weight 1/3 apiece makes the total weight of a game
 * exactly 1, which is the property that keeps the deviation shrinking at the rate Glicko-2 was
 * derived for.
 *
 * **Why the margin term exists.** Placement alone throws away most of what a mahjong result says:
 * a 1st taken by 100 points and a 1st taken by 40 000 are the same outcome to a placement-only
 * model, and they are not the same evidence. {@link MARGIN_WEIGHT} keeps placement dominant — it is
 * still what players are competing over — and lets the score gap refine it. The knob is named
 * because `docs/09` marks the whole model **[OPEN]** pending validation against archived games; a
 * tuned constant is the cheapest form that decision can take.
 */

import { RATING_DEFAULTS } from './records.js';
import type { GameLength, Placement } from '@contracts/actions.js';

// ---------------------------------------------------------------------------
// Glicko-2 constants
// ---------------------------------------------------------------------------

/** Glicko-2's rating→internal scale factor, from Glickman's paper. */
const SCALE = 173.7178;

/**
 * The system constant τ, which bounds how fast volatility may move. Glickman suggests 0.3–1.2 and
 * warns that larger values overreact to improbable results; 0.5 is the usual middle.
 */
const TAU = 0.5;

/** Convergence tolerance for the volatility iteration. */
const EPSILON = 1e-6;

/**
 * A deviation floor and ceiling. The ceiling is the published default (an unrated player); the
 * floor stops a very active account's rating from freezing solid, which is the standard practical
 * amendment to Glicko-2 and the reason ladders re-inflate RD over idle periods.
 */
const MIN_RD = 30;
const MAX_RD = RATING_DEFAULTS.rd;

/** How much of a pairwise score comes from the margin rather than from the placement alone. */
export const MARGIN_WEIGHT = 0.25;

/**
 * The score gap, in units of 1000 after uma and oka, at which the margin term is ~76 % saturated.
 * Uma alone separates adjacent places by 10 under the standard rules, so a scale of 30 leaves the
 * common cases well inside the responsive part of `tanh` and squashes the blowouts.
 */
const MARGIN_SCALE = 30;

/** One pairwise outcome's share of a 4-player game: 6 pairs, each seen from both sides. */
const PAIR_WEIGHT = 1 / 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Glicko {
  rating: number;
  rd: number;
  volatility: number;
}

export interface RatedPlayer {
  userId: string;
  place: 1 | 2 | 3 | 4;
  /** After uma + oka, in units of 1000. */
  netScore: number;
}

// ---------------------------------------------------------------------------
// The pairwise score
// ---------------------------------------------------------------------------

/**
 * What player *i* "scored" against player *j*: 1 for finishing above them, 0 below, shaded by how
 * far apart they finished.
 *
 * Placement and `netScore` never disagree about direction — `netScore` is a monotone function of
 * the final score and placement is assigned from it — so the margin only ever moves the score
 * *towards* 0.5, never across it. A narrow 1st still beats a 2nd; it just says so less loudly.
 */
export function pairwiseScore(a: RatedPlayer, b: RatedPlayer): number {
  const base = a.place < b.place ? 1 : 0;
  const margin = 0.5 + 0.5 * Math.tanh((a.netScore - b.netScore) / MARGIN_SCALE);
  return (1 - MARGIN_WEIGHT) * base + MARGIN_WEIGHT * margin;
}

// ---------------------------------------------------------------------------
// Glicko-2 proper
// ---------------------------------------------------------------------------

function g(phi: number): number {
  return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

function expectedScore(mu: number, muJ: number, phiJ: number): number {
  return 1 / (1 + Math.exp(-g(phiJ) * (mu - muJ)));
}

/**
 * Glickman's volatility iteration (the Illinois variant of regula falsi, as in the paper's
 * step 5). Separated out because it is the one part of Glicko-2 that is genuinely fiddly, and
 * because a bracketing bug here is silent — it converges to *something*.
 */
function newVolatility(sigma: number, phi: number, v: number, delta: number): number {
  const a = Math.log(sigma * sigma);
  const phiSq = phi * phi;
  const deltaSq = delta * delta;

  const f = (x: number): number => {
    const ex = Math.exp(x);
    const denom = phiSq + v + ex;
    return (ex * (deltaSq - denom)) / (2 * denom * denom) - (x - a) / (TAU * TAU);
  };

  let A = a;
  let B: number;
  if (deltaSq > phiSq + v) {
    B = Math.log(deltaSq - phiSq - v);
  } else {
    // Walk down in τ-sized steps until f turns positive, which brackets the root from below.
    let k = 1;
    while (f(a - k * TAU) < 0 && k < 100) k += 1;
    B = a - k * TAU;
  }

  let fA = f(A);
  let fB = f(B);
  let guard = 0;
  while (Math.abs(B - A) > EPSILON && guard < 100) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA /= 2;
    }
    B = C;
    fB = fC;
    guard += 1;
  }
  return Math.exp(A / 2);
}

function clampRd(rd: number): number {
  return Math.min(MAX_RD, Math.max(MIN_RD, rd));
}

/**
 * Rate one finished game.
 *
 * `current[i]` is the rating `players[i]` held going in; the result is in the same order. Every
 * player is updated against the *pre-game* ratings of the others, so the outcome does not depend on
 * the order they are processed in — which is the difference between a rating system and a race.
 */
export function rateGame(
  current: readonly Glicko[],
  players: readonly RatedPlayer[],
): Glicko[] {
  const mus = current.map((entry) => (entry.rating - 1500) / SCALE);
  const phis = current.map((entry) => entry.rd / SCALE);

  return current.map((entry, index) => {
    const mu = mus[index]!;
    const phi = phis[index]!;
    const me = players[index]!;

    let vInverse = 0;
    let deltaSum = 0;
    for (let other = 0; other < players.length; other++) {
      if (other === index) continue;
      const muJ = mus[other]!;
      const phiJ = phis[other]!;
      const gJ = g(phiJ);
      const e = expectedScore(mu, muJ, phiJ);
      const s = pairwiseScore(me, players[other]!);
      vInverse += PAIR_WEIGHT * gJ * gJ * e * (1 - e);
      deltaSum += PAIR_WEIGHT * gJ * (s - e);
    }

    // Only reachable if every opponent's expected score has saturated to 0 or 1, which needs a
    // rating gap no real ladder produces. Leaving the rating untouched beats dividing by zero.
    if (vInverse <= 0) return { ...entry };

    const v = 1 / vInverse;
    const delta = v * deltaSum;
    const sigma = newVolatility(entry.volatility, phi, v, delta);

    const phiStar = Math.sqrt(phi * phi + sigma * sigma);
    const phiNext = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
    const muNext = mu + phiNext * phiNext * deltaSum;

    return {
      rating: SCALE * muNext + 1500,
      rd: clampRd(SCALE * phiNext),
      volatility: sigma,
    };
  });
}

// ---------------------------------------------------------------------------
// Deciding whether a game is rated at all
// ---------------------------------------------------------------------------

export interface RatingSource {
  length: GameLength;
  placements: readonly Placement[];
  /** Index === seat; `null` for a bot. */
  userIds: readonly (string | null)[];
}

/**
 * The rated players of a finished game, or `null` if the game is not rated.
 *
 * Open decision 5 in `tasks/backlog.md` — *"Do bot games count toward lifetime stats?"* — takes its
 * default, *"Yes, with a UI filter; **never toward rating**"*. A seat filled by a bot makes the
 * whole game unrated rather than merely un-scoring that seat: with 2 humans and 2 bots the humans
 * would otherwise be rated on a 4-player result two of whose participants have no rating, and a
 * ladder that can be climbed by picking opponents is not a ladder.
 *
 * A tonpuusen is rated on the same scale as a hanchan. It is a shorter game and therefore noisier,
 * which Glicko-2 already answers with a wider deviation; discounting it a second time by hand would
 * be double-counting the same fact.
 */
export function ratedPlayers(source: RatingSource): RatedPlayer[] | null {
  if (source.userIds.length !== 4 || source.userIds.some((userId) => userId == null)) return null;
  if (source.placements.length !== 4) return null;

  const players: RatedPlayer[] = [];
  for (let seat = 0; seat < 4; seat++) {
    const placement = source.placements.find((entry) => entry.seat === seat);
    const userId = source.userIds[seat];
    if (placement === undefined || userId == null) return null;
    players.push({ userId, place: placement.place, netScore: placement.netScore });
  }
  return players;
}

/** A player with no row yet starts from Glicko-2's published defaults. */
export function startingGlicko(): Glicko {
  return { ...RATING_DEFAULTS };
}
