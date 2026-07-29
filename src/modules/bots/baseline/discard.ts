/**
 * Choosing a discard.
 *
 * Spec: `docs/10-bots.md` §3 — *"choose the discard minimizing shanten; break ties by, in order —
 * keep the tile count of the resulting wait high (using remaining visible copies), prefer
 * discarding honours/terminals early, simples late, prefer discarding tiles that are safe against
 * any player in riichi."*
 *
 * The tie-break order is the doc's, in the doc's order, with one addition marked below. Folding
 * inverts it: safety first and the hand's shape only as a tie-break, because a folding hand has
 * already given up on winning and is playing to not pay.
 */

import { isRedTileStr, tileStrToKind } from '@contracts/tiles.js';
import type { Action, DiscardAction } from '@contracts/actions.js';
import type { TileKind } from '@contracts/tiles.js';

import { shanten } from '@engine/index.js';

import { isolationRank, ukeire } from './context.js';
import type { BaselineContext } from './context.js';
import { dangerOf } from './danger.js';
import type { Threat } from './danger.js';
import type { BaselineKnobs } from './knobs.js';
import type { RandomSource } from '../policy.js';

export interface DiscardCandidate {
  action: DiscardAction;
  kind: TileKind;
  isRed: boolean;
  /** Shanten of the hand once this tile is gone. */
  shantenAfter: number;
  /** Live tiles that would improve the hand afterwards; `-1` until it is computed. */
  ukeireTiles: number;
  /** Worst danger across live threats; 0 with no threats, so it never perturbs a quiet hand. */
  danger: number;
  /** Whether the tile is a dora or a red five — value the hand loses by throwing it. */
  isValuable: boolean;
  /** Yaochuu first, paired yaochuu next, simples last. */
  isolation: number;
}

export function discardOptions(options: readonly Action[]): DiscardAction[] {
  return options.filter(
    (option): option is DiscardAction => option.type === 'discard' && option.riichi !== true,
  );
}

/**
 * Build a candidate per offered discard.
 *
 * `ukeireTiles` is left uncomputed here: it costs 34 shanten evaluations per candidate, and only
 * the candidates that tie on shanten ever need it. On a 14-tile hand that is the difference
 * between ~450 evaluations per turn and ~150, which the soak notices.
 */
export function buildCandidates(
  context: BaselineContext,
  offered: readonly DiscardAction[],
  threats: readonly Threat[],
  knobs: BaselineKnobs,
): DiscardCandidate[] {
  const counts = context.counts;
  return offered.map((action) => {
    const kind = tileStrToKind(action.tile);
    counts[kind]!--;
    const shantenAfter = shanten(counts, context.meldCount);
    counts[kind]!++;

    return {
      action,
      kind,
      isRed: isRedTileStr(action.tile),
      shantenAfter,
      ukeireTiles: -1,
      danger: dangerOf(kind, threats, context.visible, knobs.danger),
      isValuable: isRedTileStr(action.tile) || context.doraKinds.includes(kind),
      isolation: isolationRank(counts, kind),
    };
  });
}

function fillUkeire(context: BaselineContext, candidate: DiscardCandidate): void {
  if (candidate.ukeireTiles >= 0) return;
  const counts = context.counts;
  counts[candidate.kind]!--;
  candidate.ukeireTiles = ukeire(counts, context.meldCount, context.visible).tiles;
  counts[candidate.kind]!++;
}

/**
 * The doc's tie-break chain, as a comparator. Negative means `a` is the better discard.
 *
 * The one addition to `docs/10-bots.md` §3 is dora preservation, slotted in after ukeire: at equal
 * shape a hand that throws its own dora has strictly less to win with, and no ordering the doc
 * gives distinguishes the two. Everything else is the doc's list in the doc's order.
 */
function compareForKeep(a: DiscardCandidate, b: DiscardCandidate): number {
  if (a.shantenAfter !== b.shantenAfter) return a.shantenAfter - b.shantenAfter;
  if (a.ukeireTiles !== b.ukeireTiles) return b.ukeireTiles - a.ukeireTiles;
  if (a.isValuable !== b.isValuable) return a.isValuable ? 1 : -1;
  if (a.isolation !== b.isolation) return a.isolation - b.isolation;
  if (a.danger !== b.danger) return a.danger - b.danger;
  return a.kind - b.kind;
}

/** Folding: danger first, then throw away the least useful tile among equally safe ones. */
function compareForFold(a: DiscardCandidate, b: DiscardCandidate): number {
  if (a.danger !== b.danger) return a.danger - b.danger;
  if (a.shantenAfter !== b.shantenAfter) return a.shantenAfter - b.shantenAfter;
  if (a.isValuable !== b.isValuable) return a.isValuable ? 1 : -1;
  return a.kind - b.kind;
}

/**
 * Pick a discard.
 *
 * `folding` switches the comparator wholesale rather than reweighting it — a hand that has decided
 * to fold should not be talked out of a genbutsu tile by an attractive ukeire count.
 */
export function chooseDiscard(
  context: BaselineContext,
  offered: readonly DiscardAction[],
  options: {
    threats: readonly Threat[];
    knobs: BaselineKnobs;
    folding: boolean;
    rng: RandomSource;
  },
): DiscardAction {
  const { threats, knobs, folding, rng } = options;
  const candidates = buildCandidates(context, offered, threats, knobs);
  if (candidates.length === 1) return candidates[0]!.action;

  if (folding) {
    candidates.sort(compareForFold);
    return pickWithMistake(candidates, knobs, rng).action;
  }

  // Ukeire only for the shanten-minimising set — everything else is already ranked below them.
  const best = Math.min(...candidates.map((candidate) => candidate.shantenAfter));
  for (const candidate of candidates) {
    if (candidate.shantenAfter === best) fillUkeire(context, candidate);
  }
  candidates.sort(compareForKeep);
  return pickWithMistake(candidates, knobs, rng).action;
}

/**
 * The mistake rate of `docs/10-bots.md` §3: occasionally take the second-best discard.
 *
 * Second-best, never random — a bot that throws its winning tile is not a weaker player, it is a
 * broken one, and the difficulty setting is supposed to model a player who is worse at judging
 * close calls rather than one who is not paying attention.
 */
export function pickWithMistake(
  ranked: readonly DiscardCandidate[],
  knobs: BaselineKnobs,
  rng: RandomSource,
): DiscardCandidate {
  const first = ranked[0]!;
  const second = ranked[1];
  if (second === undefined || knobs.mistakePerMille <= 0) return first;
  return rng.nextBelow(1000) < knobs.mistakePerMille ? second : first;
}
