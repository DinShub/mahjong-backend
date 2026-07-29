/**
 * Calls and kans.
 *
 * Spec: `docs/10-bots.md` §3 — *"call pon/kan on yakuhai; call chi/pon only if it keeps a viable
 * yaku (the policy tracks tanyao/toitoi/honitsu/yakuhai intent) and improves shanten. Never call in
 * a way that leaves the hand yakuless."*
 *
 * Every decision here is the same two questions asked of a simulated post-call hand: is it closer
 * to a win, and can it still score one. The simulation is counts arithmetic rather than a second
 * engine — the call has not happened yet, so there is no state to apply it to.
 */

import { tileStrToKind } from '@contracts/tiles.js';
import type { Action, MeldType } from '@contracts/actions.js';
import type { TileKind } from '@contracts/tiles.js';

import { cloneCounts, kokushiShanten, shanten } from '@engine/index.js';
import type { TileCounts } from '@engine/index.js';

import type { BaselineContext } from './context.js';
import type { Threat } from './danger.js';
import type { BaselineKnobs } from './knobs.js';
import { hasOpenYaku, planMeldsOf, reachablePlans, valueHonours } from './yaku-intent.js';
import type { PlanMeld } from './yaku-intent.js';

/** A call, simulated. */
interface CallOutcome {
  action: Action;
  shantenAfter: number;
  /** Ranking preference when two calls are equally good: kan, then pon, then chi. */
  rank: number;
  ok: boolean;
}

function meldRank(type: Action['type']): number {
  if (type === 'daiminkan') return 0;
  if (type === 'pon') return 1;
  return 2;
}

/** Kinds a call consumes from hand, and the meld it produces. */
function simulateCall(
  context: BaselineContext,
  action: Action,
  calledKind: TileKind,
): { counts: TileCounts; meld: PlanMeld } | null {
  const counts = cloneCounts(context.counts);
  const used: TileKind[] = [];

  if (action.type === 'chi' || action.type === 'pon') {
    for (const tile of action.tiles) used.push(tileStrToKind(tile));
  } else if (action.type === 'daiminkan') {
    used.push(calledKind, calledKind, calledKind);
  } else {
    return null;
  }

  for (const kind of used) {
    if (counts[kind]! === 0) return null;
    counts[kind]!--;
  }

  const type: MeldType =
    action.type === 'chi' ? 'chi' : action.type === 'pon' ? 'pon' : 'daiminkan';
  return { counts, meld: { type, kinds: [...used, calledKind] } };
}

/**
 * The tile the open window is about.
 *
 * During `awaiting-calls` the engine has not advanced the turn yet, so the discarder is still
 * `view.turn` and the tile in question is the last one in their pond.
 */
export function calledTileKind(context: BaselineContext): TileKind | null {
  if (context.view.phase !== 'awaiting-calls') return null;
  const discarder = context.view.players[context.view.turn];
  const last = discarder?.discards.at(-1);
  return last === undefined ? null : tileStrToKind(last.tile);
}

/**
 * Decide whether to take one of the offered calls.
 *
 * Returns `null` for "pass". Ron is not considered here — the policy takes a win before it ever
 * gets this far.
 */
export function chooseCall(
  context: BaselineContext,
  options: readonly Action[],
  settings: { knobs: BaselineKnobs; threats: readonly Threat[]; folding: boolean },
): Action | null {
  if (settings.folding) return null;

  const calledKind = calledTileKind(context);
  if (calledKind === null) return null;

  const melds = planMeldsOf(context.me.melds);
  const honours = valueHonours(context);
  const outcomes: CallOutcome[] = [];

  for (const action of options) {
    if (action.type !== 'chi' && action.type !== 'pon' && action.type !== 'daiminkan') continue;
    const simulated = simulateCall(context, action, calledKind);
    if (simulated === null) continue;

    const shantenAfter = shanten(simulated.counts, context.meldCount + 1);
    // Slack is the shanten *plus one*: a call is always followed by a discard, so the hand can
    // shed one more offending tile than its shanten suggests. Without the +1 an open tanyao hand
    // holding the honour it is about to throw reads as having no plan at all.
    const plans = reachablePlans(
      context,
      simulated.counts,
      [...melds, simulated.meld],
      Math.max(0, shantenAfter) + 1,
    );

    const isYakuhaiSet = action.type !== 'chi' && honours.has(calledKind);
    // A yakuhai set is its own reason: it *is* the yaku, so holding shanten is enough. Everything
    // else has to actually bring the hand forward.
    const improves = isYakuhaiSet
      ? shantenAfter <= context.shanten
      : shantenAfter < context.shanten;
    const keepsYaku = !settings.knobs.requireYakuPlan || hasOpenYaku(plans);

    // A daiminkan is a free extra dora for the whole table; take it only for a value triplet or
    // when the hand is genuinely closer afterwards.
    const kanIsWorthIt =
      action.type !== 'daiminkan' || isYakuhaiSet || shantenAfter < context.shanten;

    outcomes.push({
      action,
      shantenAfter,
      rank: meldRank(action.type),
      ok: improves && keepsYaku && kanIsWorthIt,
    });
  }

  const viable = outcomes.filter((outcome) => outcome.ok);
  if (viable.length === 0) return null;

  viable.sort((a, b) => a.shantenAfter - b.shantenAfter || a.rank - b.rank);
  return viable[0]!.action;
}

/**
 * Kan on your own turn: ankan and shouminkan.
 *
 * Both are taken when they are *free* — when the hand is no further from a win afterwards. A kan
 * flips a dora for everyone, so a kan that costs shape is a gift to three opponents; a kan that
 * costs nothing is an extra draw, an extra dora and, in riichi, an extra ura.
 *
 * Never while folding: the hand has given up on winning, and the new indicator only makes the
 * riichi it is hiding from more expensive.
 */
export function chooseKan(
  context: BaselineContext,
  options: readonly Action[],
  settings: { folding: boolean },
): Action | null {
  if (settings.folding) return null;

  for (const action of options) {
    if (action.type === 'ankan') {
      const counts = cloneCounts(context.counts);
      counts[action.kind]! -= 4;
      if (shanten(counts, context.meldCount + 1) <= context.shanten) return action;
    } else if (action.type === 'shouminkan') {
      const kind = tileStrToKind(action.tile);
      const counts = cloneCounts(context.counts);
      counts[kind]!--;
      // The pon becomes a kan, so the meld count is unchanged — only the concealed part shrinks.
      if (shanten(counts, context.meldCount) <= context.shanten) return action;
    }
  }
  return null;
}

/**
 * Nine terminals: abort, or play for kokushi?
 *
 * A kyuushu hand is worth keeping only when it is a real kokushi attempt. Eleven distinct
 * terminals and honours with a pair is 1-shanten for a yakuman; nine scattered ones is a hand that
 * will take an exhaustive draw at best, and the redeal is worth more than the honba.
 */
export const KOKUSHI_KEEP_SHANTEN = 3;

export function shouldDeclareKyuushu(context: BaselineContext): boolean {
  return kokushiShanten(context.counts, context.meldCount) >= KOKUSHI_KEEP_SHANTEN;
}
