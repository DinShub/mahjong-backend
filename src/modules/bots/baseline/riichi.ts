/**
 * Riichi, and the decision to give up.
 *
 * Spec: `docs/10-bots.md` §3 — *"Riichi: declare when tenpai and closed, unless the hand is already
 * worth a mangan-plus without it or the wait is fewer than 3 remaining tiles and it's late in the
 * hand."* and *"Fold: if a player declares riichi and the bot's own hand is ≥2 shanten … switch to
 * pure safe-tile discarding."*
 *
 * Both decisions are thresholds on numbers the seat can actually see: its own shanten, its own
 * dora, the wait it would be declaring on, and how many tiles of that wait are still unaccounted
 * for. Nothing here estimates an opponent's hand.
 */

import { isRedTileStr, tileStrToKind } from '@contracts/tiles.js';
import type { Action, DiscardAction } from '@contracts/actions.js';
import type { TileKind } from '@contracts/tiles.js';

import { unseenCopies, waits } from '@engine/index.js';

import type { BaselineContext } from './context.js';
import { dangerOf } from './danger.js';
import type { Threat } from './danger.js';
import type { BaselineKnobs } from './knobs.js';

/**
 * Whether to stop playing this hand.
 *
 * Tenpai never folds. That is not in the doc as a separate rule, but it falls out of the
 * thresholds and it is worth stating: a tenpai hand is one tile from a win and is also the hand
 * that takes the tenpai payment at an exhaustive draw, so the price of folding it is two payments,
 * not one.
 */
export function shouldFold(
  context: BaselineContext,
  threats: readonly Threat[],
  knobs: BaselineKnobs,
): boolean {
  if (threats.length === 0) return false;
  if (context.shanten <= 0) return false;
  if (context.shanten >= knobs.foldShanten) return true;
  return context.doraCount === 0 && context.shanten >= knobs.foldShantenNoDora;
}

export interface RiichiCandidate {
  action: DiscardAction;
  kind: TileKind;
  /** Faces the hand would be waiting on. */
  waitKinds: TileKind[];
  /** How many of them are still unseen — the "3 remaining tiles" of the doc's rule. */
  waitTiles: number;
  /** A wait containing a face this seat has discarded can never be ronned on. */
  furiten: boolean;
  danger: number;
  /** Whether the declaring discard throws away a dora or a red five. */
  isValuable: boolean;
}

export function riichiOptions(options: readonly Action[]): DiscardAction[] {
  return options.filter(
    (option): option is DiscardAction => option.type === 'discard' && option.riichi === true,
  );
}

export function evaluateRiichi(
  context: BaselineContext,
  offered: readonly DiscardAction[],
  settings: { knobs: BaselineKnobs; threats: readonly Threat[] },
): RiichiCandidate[] {
  const counts = context.counts;
  return offered.map((action) => {
    const kind = tileStrToKind(action.tile);
    counts[kind]!--;
    const waitKinds = waits(counts, context.meldCount);
    counts[kind]!++;

    let waitTiles = 0;
    for (const wait of waitKinds) waitTiles += unseenCopies(context.visible, wait);

    return {
      action,
      kind,
      waitKinds,
      waitTiles,
      furiten: waitKinds.some((wait) => context.myDiscardKinds.has(wait)),
      danger: dangerOf(kind, settings.threats, context.visible, settings.knobs.danger),
      isValuable: isRedTileStr(action.tile) || context.doraKinds.includes(kind),
    };
  });
}

/**
 * The riichi to declare, or `null` to stay quiet.
 *
 * A furiten wait is not refused outright — it still wins by tsumo, still takes the tenpai payment
 * and still collects ura — but it loses every ron, so it sorts below any wait that does not.
 */
export function chooseRiichi(
  context: BaselineContext,
  options: readonly Action[],
  settings: { knobs: BaselineKnobs; threats: readonly Threat[] },
): DiscardAction | null {
  const offered = riichiOptions(options);
  if (offered.length === 0) return null;

  const { knobs } = settings;
  // Already worth a mangan without it: the stick and the locked hand buy nothing but ura.
  if (context.doraCount >= knobs.riichiSkipDora) return null;

  // Furiten first: a wait it cannot ron on wins far less. Then the widest wait, then value — a
  // riichi that throws its own dora to declare on the same wait is the same bet for less money —
  // then safety, then the kind, so the choice is deterministic.
  const candidates = evaluateRiichi(context, offered, settings);
  candidates.sort(
    (a, b) =>
      Number(a.furiten) - Number(b.furiten) ||
      b.waitTiles - a.waitTiles ||
      Number(a.isValuable) - Number(b.isValuable) ||
      a.danger - b.danger ||
      a.kind - b.kind,
  );

  const best = candidates[0]!;
  const late = context.wallRemaining <= knobs.lateWallRemaining;
  if (late && best.waitTiles < knobs.riichiMinWaitLate) return null;
  return best.action;
}
