/**
 * Yaku intent — what this hand could still win with.
 *
 * Spec: `docs/10-bots.md` §3 — *"call chi/pon only if it keeps a viable yaku (the policy tracks
 * tanyao/toitoi/honitsu/yakuhai intent) and improves shanten. **Never call in a way that leaves the
 * hand yakuless.**"*
 *
 * That last rule is the one worth being careful about. A yakuless open hand cannot win at all: the
 * engine will not even offer it the ron (`legalActions` refuses a scoreless win), so the hand plays
 * on to an exhaustive draw having spent its concealment for nothing. It is the single most common
 * way a naive bot ruins itself, and it is invisible in testing unless something asserts on it —
 * which the harness does.
 *
 * "Reachable" here is deliberately generous: it asks whether a plan is still *possible*, not
 * whether it is likely. A tighter test would need hand reading, and being too strict costs real
 * calls; being too loose only costs a slightly worse hand.
 */

import {
  KIND_EAST,
  KIND_HAKU,
  TILE_KIND_COUNT,
  isHonorKind,
  isYaochuuKind,
  suitOfKind,
  tileStrToKind,
} from '@contracts/tiles.js';
import type { MeldType } from '@contracts/actions.js';
import type { TileKind } from '@contracts/tiles.js';
import type { MeldWire } from '@contracts/actions.js';

import type { TileCounts } from '@engine/index.js';

import type { BaselineContext } from './context.js';

export type YakuPlan = 'menzen' | 'yakuhai' | 'tanyao' | 'honitsu' | 'chinitsu' | 'toitoi';

/** A meld reduced to what intent detection cares about. */
export interface PlanMeld {
  type: MeldType;
  kinds: TileKind[];
}

export function planMeldsOf(melds: readonly MeldWire[]): PlanMeld[] {
  return melds.map((meld) => ({ type: meld.type, kinds: meld.tiles.map(tileStrToKind) }));
}

/** Value honours for a seat: its own wind, the round wind, and the three dragons. */
export function valueHonours(context: BaselineContext): Set<TileKind> {
  return new Set<TileKind>([
    KIND_EAST + context.seatWind,
    KIND_EAST + context.roundWind,
    KIND_HAKU,
    KIND_HAKU + 1,
    KIND_HAKU + 2,
  ]);
}

function allKinds(counts: TileCounts, melds: readonly PlanMeld[]): TileKind[] {
  const kinds: TileKind[] = [];
  for (let kind = 0; kind < TILE_KIND_COUNT; kind++) {
    for (let n = 0; n < counts[kind]!; n++) kinds.push(kind);
  }
  for (const meld of melds) kinds.push(...meld.kinds);
  return kinds;
}

/**
 * Which yaku this hand could still be built around.
 *
 * `slack` is how many tiles the hand can still afford to throw away — its shanten, roughly. A plan
 * that needs three offending tiles gone is reachable from 3 shanten and not from tenpai.
 */
export function reachablePlans(
  context: BaselineContext,
  counts: TileCounts,
  melds: readonly PlanMeld[],
  slack: number,
): Set<YakuPlan> {
  const plans = new Set<YakuPlan>();
  const isClosed = melds.every((meld) => meld.type === 'ankan');
  if (isClosed) plans.add('menzen');

  const honours = valueHonours(context);
  const tiles = allKinds(counts, melds);

  // Yakuhai: a value triplet already melded, or two copies still in hand to pon with.
  const meldedYakuhai = melds.some(
    (meld) => meld.type !== 'chi' && honours.has(meld.kinds[0] ?? -1) && meld.kinds.length >= 3,
  );
  let concealedYakuhai = false;
  for (const kind of honours) if (counts[kind]! >= 2) concealedYakuhai = true;
  if (meldedYakuhai || concealedYakuhai) plans.add('yakuhai');

  // Tanyao: every terminal and honour has to go, and a meld containing one is a permanent no.
  const meldHasYaochuu = melds.some((meld) => meld.kinds.some(isYaochuuKind));
  if (context.view.config.kuitan || isClosed) {
    const yaochuuHeld = tiles.filter(isYaochuuKind).length;
    if (!meldHasYaochuu && yaochuuHeld <= slack) plans.add('tanyao');
  }

  // Honitsu / chinitsu: count what stays if the hand commits to each suit.
  for (const suit of ['m', 'p', 's'] as const) {
    const inSuit = tiles.filter((kind) => !isHonorKind(kind) && suitOfKind(kind) === suit).length;
    const honourTiles = tiles.filter(isHonorKind).length;
    const offSuit = tiles.length - inSuit - honourTiles;
    if (offSuit <= slack && inSuit + honourTiles >= 8) plans.add('honitsu');
    if (offSuit + honourTiles <= slack && inSuit >= 9) plans.add('chinitsu');
  }

  // Toitoi: no run may survive, so a chi kills it outright.
  if (!melds.some((meld) => meld.type === 'chi')) {
    let sets = melds.length;
    for (let kind = 0; kind < TILE_KIND_COUNT; kind++) if (counts[kind]! >= 2) sets++;
    if (sets >= 4) plans.add('toitoi');
  }

  return plans;
}

/** Plans that survive opening the hand. `menzen` is the one that does not. */
export function openPlans(plans: ReadonlySet<YakuPlan>): YakuPlan[] {
  return [...plans].filter((plan) => plan !== 'menzen');
}

/** Whether an open hand built like this could score a yaku at all. */
export function hasOpenYaku(plans: ReadonlySet<YakuPlan>): boolean {
  return openPlans(plans).length > 0;
}
