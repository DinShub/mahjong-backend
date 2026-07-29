/**
 * Shared helpers for bot tests.
 *
 * Not part of the shipped build and not counted in coverage, exactly like `engine/testkit.ts`.
 *
 * Every helper here goes through a real `GameState` and a real `buildPlayerView`. A policy test
 * that hand-writes a `PlayerView` literal proves the policy handles a shape the server never
 * produces; going through the engine means the fixtures stay honest, and it is also the only way
 * to be sure the policy is deciding from information a human in that seat would have.
 */

import { SEATS } from '@contracts/actions.js';
import type { Action, BotLevel, PlayerInfo, Seat } from '@contracts/actions.js';
import type { PlayerView, Prompt } from '@contracts/views.js';

import { buildPlayerView, legalActions, promptOptions, prng } from '@engine/index.js';
import type { GameState } from '@engine/index.js';

import { BaselineV1Policy } from './baseline/index.js';
import { buildContext } from './baseline/context.js';
import type { BaselineContext } from './baseline/context.js';
import { knobsFor } from './baseline/knobs.js';
import type { BaselineKnobs } from './baseline/knobs.js';
import { botPlayerInfoFor, profileForLevel } from './profiles.js';
import type { RandomSource } from './policy.js';

export const TEST_PLAYERS: PlayerInfo[] = SEATS.map((seat) =>
  botPlayerInfoFor(profileForLevel('normal'), seat),
);

/** The view seat `seat` would be sent right now. */
export function viewOf(state: GameState, seat: Seat, prompt: Prompt | null = null): PlayerView {
  return buildPlayerView(state, seat, {
    tableId: 'test',
    seq: 1,
    players: TEST_PLAYERS,
    prompt,
  });
}

/** The analysis `baseline_v1` would build for that seat. */
export function contextOf(state: GameState, seat: Seat): BaselineContext {
  return buildContext(viewOf(state, seat));
}

/** The wire options that seat would be prompted with. */
export function optionsOf(state: GameState, seat: Seat): Action[] {
  return promptOptions(legalActions(state, seat));
}

/** Every roll comes up 0: the shortest pacing delay, and every per-mille check *passes*. */
export const ZERO_RNG: RandomSource = { nextBelow: () => 0 };

/** Every roll comes up as high as it can: the longest delay, and no per-mille check passes. */
export const MAX_RNG: RandomSource = { nextBelow: (bound) => bound - 1 };

/**
 * Named for what they do to the policy rather than to the stream — a mistake rate is a
 * `nextBelow(1000) < rate` check, so the all-zero stub is the one that always errs.
 */
export const ALWAYS_MISTAKES = ZERO_RNG;
export const NEVER_MISTAKES = MAX_RNG;

export function policyFor(
  level: BotLevel = 'normal',
  overrides: Partial<BaselineKnobs> = {},
  rng: RandomSource = NEVER_MISTAKES,
): BaselineV1Policy {
  return new BaselineV1Policy(level, { ...knobsFor(level), ...overrides }, rng);
}

/** What the policy would do in this seat right now. */
export function decideFor(
  state: GameState,
  seat: Seat,
  policy: BaselineV1Policy = policyFor(),
): Action {
  const options = optionsOf(state, seat);
  return policy.decide({ view: viewOf(state, seat), options, deadlineMs: 1_000 });
}

/** A seeded RNG, for tests that need a real distribution rather than a stub. */
export function seededRng(seed: string): RandomSource {
  return prng(seed);
}
