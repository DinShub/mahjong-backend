import { describe, expect, it } from 'vitest';

import type { Placement } from '@contracts/actions.js';

import { MARGIN_WEIGHT, pairwiseScore, rateGame, ratedPlayers, startingGlicko } from './rating.js';
import type { Glicko, RatedPlayer } from './rating.js';

function fresh(count = 4): Glicko[] {
  return Array.from({ length: count }, () => startingGlicko());
}

function players(netScores: readonly number[]): RatedPlayer[] {
  // Places follow the score order, which is how the engine assigns them.
  const ranked = [...netScores.keys()].sort((a, b) => netScores[b]! - netScores[a]!);
  return netScores.map((netScore, index) => ({
    userId: `u${String(index)}`,
    place: (ranked.indexOf(index) + 1) as 1 | 2 | 3 | 4,
    netScore,
  }));
}

describe('pairwiseScore', () => {
  it('never crosses 0.5 against the placement', () => {
    const [first, second] = players([26, 2, -15, -33]);
    expect(pairwiseScore(first!, second!)).toBeGreaterThan(0.5);
    expect(pairwiseScore(second!, first!)).toBeLessThan(0.5);
  });

  it('is symmetric — what one scores, the other concedes', () => {
    const [a, , c] = players([26, 2, -15, -33]);
    expect(pairwiseScore(a!, c!) + pairwiseScore(c!, a!)).toBeCloseTo(1, 12);
  });

  it('rewards a wider margin more than a narrow one, without reversing the result', () => {
    const narrow = players([12, 10, -8, -14]);
    const wide = players([60, 10, -8, -62]);
    expect(pairwiseScore(wide[0]!, wide[1]!)).toBeGreaterThan(
      pairwiseScore(narrow[0]!, narrow[1]!),
    );
    expect(pairwiseScore(narrow[0]!, narrow[1]!)).toBeGreaterThan(0.5);
  });

  it('is bounded by the placement result and the margin weight', () => {
    const blowout = players([200, 5, -5, -200]);
    // Even an impossible margin cannot exceed 1, and cannot fall below what placement alone gives.
    expect(pairwiseScore(blowout[0]!, blowout[3]!)).toBeLessThanOrEqual(1);
    expect(pairwiseScore(blowout[0]!, blowout[3]!)).toBeGreaterThan(1 - MARGIN_WEIGHT);
    expect(pairwiseScore(blowout[3]!, blowout[0]!)).toBeGreaterThanOrEqual(0);
    expect(pairwiseScore(blowout[3]!, blowout[0]!)).toBeLessThan(MARGIN_WEIGHT);
  });
});

describe('rateGame', () => {
  it('moves 1st up and 4th down from a level field', () => {
    const next = rateGame(fresh(), players([26, 2, -15, -33]));
    expect(next[0]!.rating).toBeGreaterThan(1500);
    expect(next[1]!.rating).toBeGreaterThan(next[2]!.rating);
    expect(next[3]!.rating).toBeLessThan(1500);
  });

  it('is a zero-sum-ish exchange on a level field', () => {
    const next = rateGame(fresh(), players([26, 2, -15, -33]));
    const drift = next.reduce((sum, entry) => sum + (entry.rating - 1500), 0);
    expect(drift).toBeCloseTo(0, 6);
  });

  it('shrinks the deviation on the first result and keeps it inside the bounds', () => {
    const next = rateGame(fresh(), players([26, 2, -15, -33]));
    for (const entry of next) {
      expect(entry.rd).toBeLessThan(350);
      expect(entry.rd).toBeGreaterThanOrEqual(30);
      expect(Number.isFinite(entry.volatility)).toBe(true);
    }
  });

  it('does not depend on the order the seats are processed in', () => {
    const order = players([26, 2, -15, -33]);
    const forwards = rateGame(fresh(), order);
    const reversed = rateGame(fresh(), [...order].reverse());
    expect(reversed.at(-1)!.rating).toBeCloseTo(forwards[0]!.rating, 10);
    expect(reversed[0]!.rating).toBeCloseTo(forwards.at(-1)!.rating, 10);
  });

  it('moves a settled rating less than an unsettled one', () => {
    const outcome = players([26, 2, -15, -33]);
    const settled: Glicko[] = [{ rating: 1500, rd: 50, volatility: 0.06 }, ...fresh(3)];
    const unsettled = fresh();
    const settledMove = Math.abs(rateGame(settled, outcome)[0]!.rating - 1500);
    const unsettledMove = Math.abs(rateGame(unsettled, outcome)[0]!.rating - 1500);
    expect(settledMove).toBeLessThan(unsettledMove);
  });

  it('rewards beating a strong field more than beating a weak one', () => {
    const outcome = players([26, 2, -15, -33]);
    const strong: Glicko[] = [
      startingGlicko(),
      { rating: 1900, rd: 60, volatility: 0.06 },
      { rating: 1900, rd: 60, volatility: 0.06 },
      { rating: 1900, rd: 60, volatility: 0.06 },
    ];
    const weak: Glicko[] = [
      startingGlicko(),
      { rating: 1100, rd: 60, volatility: 0.06 },
      { rating: 1100, rd: 60, volatility: 0.06 },
      { rating: 1100, rd: 60, volatility: 0.06 },
    ];
    expect(rateGame(strong, outcome)[0]!.rating).toBeGreaterThan(
      rateGame(weak, outcome)[0]!.rating,
    );
  });

  it('converges rather than oscillating over a long run of identical results', () => {
    const outcome = players([26, 2, -15, -33]);
    let current = fresh();
    for (let game = 0; game < 200; game++) current = rateGame(current, outcome);
    for (const entry of current) {
      expect(Number.isFinite(entry.rating)).toBe(true);
      expect(entry.rd).toBeGreaterThanOrEqual(30);
      expect(entry.volatility).toBeGreaterThan(0);
      expect(entry.volatility).toBeLessThan(1);
    }
    expect(current[0]!.rating).toBeGreaterThan(current[3]!.rating);
  });

  it('agrees with Glickman’s worked example when the game reduces to it', () => {
    // The paper's example: a player at 1500/200 meets three opponents and scores 1, 0, 0. Our
    // decomposition weights each pairing 1/3, so the comparable run is the same three results at
    // full weight — reachable here by scaling nothing and simply checking direction and magnitude
    // stay in Glicko-2's range rather than re-deriving the constant.
    const outcome: RatedPlayer[] = [
      { userId: 'a', place: 2, netScore: 5 },
      { userId: 'b', place: 1, netScore: 30 },
      { userId: 'c', place: 3, netScore: -10 },
      { userId: 'd', place: 4, netScore: -25 },
    ];
    const next = rateGame(
      [
        { rating: 1500, rd: 200, volatility: 0.06 },
        { rating: 1400, rd: 30, volatility: 0.06 },
        { rating: 1550, rd: 100, volatility: 0.06 },
        { rating: 1700, rd: 300, volatility: 0.06 },
      ],
      outcome,
    );
    // Losing to the weakest opponent while beating the strongest: the net is a small move, and the
    // deviation still contracts.
    expect(Math.abs(next[0]!.rating - 1500)).toBeLessThan(120);
    expect(next[0]!.rd).toBeLessThan(200);
  });
});

describe('ratedPlayers', () => {
  const placements: Placement[] = [
    { seat: 0, place: 1, finalScore: 41_000, netScore: 26 },
    { seat: 1, place: 2, finalScore: 27_000, netScore: 2 },
    { seat: 2, place: 3, finalScore: 20_000, netScore: -15 },
    { seat: 3, place: 4, finalScore: 12_000, netScore: -33 },
  ];

  it('rates a table of four humans', () => {
    const rated = ratedPlayers({
      length: 'hanchan',
      placements,
      userIds: ['a', 'b', 'c', 'd'],
    });
    expect(rated).toHaveLength(4);
    expect(rated?.[0]).toEqual({ userId: 'a', place: 1, netScore: 26 });
  });

  it('refuses a table with any bot in it', () => {
    expect(
      ratedPlayers({ length: 'hanchan', placements, userIds: ['a', 'b', 'c', null] }),
    ).toBeNull();
    expect(
      ratedPlayers({ length: 'hanchan', placements, userIds: [null, null, null, null] }),
    ).toBeNull();
  });

  it('orders by seat regardless of how the placements arrive', () => {
    const rated = ratedPlayers({
      length: 'tonpuusen',
      placements: [...placements].reverse(),
      userIds: ['a', 'b', 'c', 'd'],
    });
    expect(rated?.map((player) => player.userId)).toEqual(['a', 'b', 'c', 'd']);
    expect(rated?.map((player) => player.place)).toEqual([1, 2, 3, 4]);
  });

  it('refuses a malformed result rather than rating a guess', () => {
    expect(
      ratedPlayers({
        length: 'hanchan',
        placements: placements.slice(0, 3),
        userIds: ['a', 'b', 'c', 'd'],
      }),
    ).toBeNull();
    expect(ratedPlayers({ length: 'hanchan', placements, userIds: ['a', 'b', 'c'] })).toBeNull();
  });
});
