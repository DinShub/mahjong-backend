/**
 * Difficulty knobs for `baseline_v1`.
 *
 * Spec: `docs/10-bots.md` §3 — the knobs modulate *"fold threshold, whether suji/one-chance
 * reasoning is used at all, riichi discipline, and a random 'mistake rate' that occasionally picks
 * the second-best discard. `easy` folds rarely and reads no danger — the goal is a bot a beginner
 * can beat."*
 *
 * They are data, not branches: every level runs the same code, which is what stops `easy` from
 * quietly becoming a second policy that nothing tests.
 */

import type { BotLevel } from '@contracts/actions.js';

/** How much danger reading a level is allowed. */
export type DangerModel =
  /** Genbutsu only, and only while folding. Reads nothing during ordinary play. */
  | 'none'
  /** Genbutsu plus suji. */
  | 'suji'
  /** Genbutsu, suji, and no-chance / one-chance counting from visible copies. */
  | 'full';

export interface BaselineKnobs {
  danger: DangerModel;
  /** Fold against a live riichi at this shanten or worse. */
  foldShanten: number;
  /**
   * Fold at this shanten or worse when the hand holds no dora at all.
   *
   * `docs/10-bots.md` §3 says "≥2 shanten, or ≥3 shanten with no dora", but ≥3 is subsumed by ≥2 —
   * a worthless hand should fold *sooner* than a valuable one, not later. The knob is therefore the
   * lower threshold, which is what the sentence was reaching for.
   */
  foldShantenNoDora: number;
  /** Chance, per mille, of taking the second-best discard instead of the best. */
  mistakePerMille: number;
  /** Skip riichi when the closed hand already counts this many dora (it is worth mangan without). */
  riichiSkipDora: number;
  /** Late in the hand, decline riichi on a wait with fewer than this many tiles left. */
  riichiMinWaitLate: number;
  /** Live wall count at or below which "late in the hand" begins. */
  lateWallRemaining: number;
  /** Whether an open call must leave a reachable yaku. Always true; a knob only so tests can see it. */
  requireYakuPlan: boolean;
}

const NORMAL: BaselineKnobs = {
  danger: 'suji',
  foldShanten: 2,
  foldShantenNoDora: 1,
  mistakePerMille: 40,
  riichiSkipDora: 5,
  riichiMinWaitLate: 3,
  lateWallRemaining: 12,
  requireYakuPlan: true,
};

export const BASELINE_KNOBS: Readonly<Record<BotLevel, BaselineKnobs>> = Object.freeze({
  easy: Object.freeze({
    ...NORMAL,
    danger: 'none',
    // Folds only when the hand is hopeless, so a beginner sees a bot that keeps pushing.
    foldShanten: 4,
    foldShantenNoDora: 3,
    mistakePerMille: 150,
  }),
  normal: Object.freeze(NORMAL),
  hard: Object.freeze({
    ...NORMAL,
    danger: 'full',
    mistakePerMille: 0,
  }),
});

/**
 * Knobs for a level, with `botProfiles.params` layered on top.
 *
 * Unknown keys are ignored rather than rejected: a profile row written for `baseline_v2` must not
 * be able to crash a `baseline_v1` seat, and an operator typo should degrade to the default.
 */
export function knobsFor(
  level: BotLevel,
  params: Readonly<Record<string, unknown>> = {},
): BaselineKnobs {
  const base = BASELINE_KNOBS[level];
  const merged: BaselineKnobs = { ...base };
  // Written through an index view: the check above is a runtime one, so the assignment cannot be
  // expressed in the type system without enumerating every knob.
  const target = merged as unknown as Record<string, unknown>;
  for (const key of Object.keys(base) as (keyof BaselineKnobs)[]) {
    const value = params[key];
    if (typeof value === typeof base[key]) target[key] = value;
  }
  if (merged.danger !== 'none' && merged.danger !== 'suji' && merged.danger !== 'full') {
    merged.danger = base.danger;
  }
  return merged;
}
