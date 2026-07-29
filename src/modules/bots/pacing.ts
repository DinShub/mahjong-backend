/**
 * How long a bot waits before answering.
 *
 * Spec: `docs/10-bots.md` §3 — "decisions are delayed 400–1200 ms (jittered, longer for calls and
 * riichi) so the table has a human rhythm. A bot that answers in 3 ms makes the game feel broken."
 *
 * It is a rendering concern rather than a strategic one, so it lives outside the policy: a policy
 * returns an answer, the seat decides when to hand it over. That also means the headless harness
 * can set every delay to zero without touching a line of policy code.
 */

import type { Action } from '@contracts/actions.js';
import type { RandomSource } from './policy.js';

export interface PacingConfig {
  /** Inclusive bounds for an ordinary turn decision. */
  minMs: number;
  maxMs: number;
  /**
   * Bounds for a call window or a riichi declaration.
   *
   * Longer, because a human hesitating over a call is the tell the table reads, and because an
   * instant pon after a discard looks like the server decided rather than a player.
   */
  callMinMs: number;
  callMaxMs: number;
}

export const DEFAULT_PACING: PacingConfig = Object.freeze({
  minMs: 400,
  maxMs: 1200,
  callMinMs: 700,
  callMaxMs: 1600,
});

/** Every delay is zero. What the harness and the load test use. */
export const INSTANT_PACING: PacingConfig = Object.freeze({
  minMs: 0,
  maxMs: 0,
  callMinMs: 0,
  callMaxMs: 0,
});

const CALL_TYPES: ReadonlySet<Action['type']> = new Set([
  'chi',
  'pon',
  'daiminkan',
  'ron',
  'shouminkan',
  'ankan',
]);

/** Whether this prompt is one of the slower kinds: a call window, a kan, or a riichi discard. */
export function isDeliberateDecision(options: readonly Action[]): boolean {
  return options.some(
    (action) =>
      CALL_TYPES.has(action.type) || (action.type === 'discard' && action.riichi === true),
  );
}

/**
 * A jittered delay for one decision.
 *
 * Uniform over the whole range rather than centred: the point is that two consecutive decisions
 * should not look alike, and a normal distribution around 800 ms is more regular than it feels.
 */
export function decisionDelayMs(
  options: readonly Action[],
  rng: RandomSource,
  config: PacingConfig = DEFAULT_PACING,
): number {
  const deliberate = isDeliberateDecision(options);
  const min = deliberate ? config.callMinMs : config.minMs;
  const max = deliberate ? config.callMaxMs : config.maxMs;
  if (max <= min) return Math.max(0, min);
  return min + rng.nextBelow(max - min + 1);
}
