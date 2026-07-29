/**
 * "How likely is this tile to deal in?"
 *
 * Spec: `docs/10-bots.md` §3 — safety is *"genbutsu — tiles already in that player's pond — then
 * suji, then one-chance"*, and which of those a bot may use is a difficulty knob.
 *
 * The output is a number per tile face, not a probability. Only the **ordering** is meant to be
 * trustworthy: genbutsu below suji below one-chance below unknown. Anything finer would be a
 * pretence — `baseline_v1` does no opponent hand reading at all, and the honest way to say that is
 * a table of constants with the reasoning written next to each one.
 *
 * Threats are riichi seats. An open hand with three yakuhai melds is at least as frightening, but
 * recognising it is hand reading, and this is the baseline; `docs/10-bots.md` §4 is where that goes.
 */

import { isHonorKind, rankOfKind, tileStrToKind } from '@contracts/tiles.js';
import type { Seat } from '@contracts/actions.js';
import type { TileKind } from '@contracts/tiles.js';
import type { PlayerView } from '@contracts/views.js';

import { unseenCopies } from '@engine/index.js';
import type { TileCounts } from '@engine/index.js';

import type { DangerModel } from './knobs.js';

/** A seat that could ron, and what it has already shown it cannot ron on. */
export interface Threat {
  seat: Seat;
  /** Faces this seat can never win on — its own pond, plus everything passed since it declared. */
  genbutsu: ReadonlySet<TileKind>;
}

/** Danger of a tile that is provably safe. */
export const SAFE = 0;

/**
 * Base danger by rank, before any reasoning is applied.
 *
 * Terminals below 2/8 below 3/7 below the middle tiles, which is the received ordering and matches
 * the shape of the waits that can be on them: a 4 can be caught by six different ryanmen, a 1 by
 * one penchan and one ryanmen.
 */
function baseDanger(kind: TileKind): number {
  if (isHonorKind(kind)) return 6;
  const rank = rankOfKind(kind);
  if (rank === 1 || rank === 9) return 6;
  if (rank === 2 || rank === 8) return 8;
  if (rank === 3 || rank === 7) return 9;
  return 10;
}

/** Whether `rank ± 3` is genbutsu, i.e. the ryanmen that would catch this tile is dead. */
function sujiState(
  kind: TileKind,
  genbutsu: ReadonlySet<TileKind>,
): 'none' | 'half' | 'full' | 'n/a' {
  if (isHonorKind(kind)) return 'n/a';
  const rank = rankOfKind(kind);
  const below = genbutsu.has(kind - 3) && rank >= 4;
  const above = genbutsu.has(kind + 3) && rank <= 6;
  if (rank <= 3) return above ? 'full' : 'none';
  if (rank >= 7) return below ? 'full' : 'none';
  if (below && above) return 'full';
  return below || above ? 'half' : 'none';
}

/**
 * How many ways an opponent could still be holding a ryanmen that waits on this tile.
 *
 * A ryanmen catching `X` is held as `X+1 X+2` or `X-1 X-2`. If every copy of one tile in a pair is
 * already visible, that pair cannot exist — no chance. If exactly one copy is left, it is the
 * one-chance the doc names. Counting from what is visible is the whole trick, and it is why
 * {@link visibleCounts} exists.
 */
export function ryanmenChances(kind: TileKind, visible: TileCounts): number {
  if (isHonorKind(kind)) return 0;
  const rank = rankOfKind(kind);
  let best = 0;
  if (rank >= 3) {
    best = Math.max(
      best,
      Math.min(unseenCopies(visible, kind - 2), unseenCopies(visible, kind - 1)),
    );
  }
  if (rank <= 7) {
    best = Math.max(
      best,
      Math.min(unseenCopies(visible, kind + 1), unseenCopies(visible, kind + 2)),
    );
  }
  return best;
}

/**
 * Danger of one face against one threat.
 *
 * The caps are the interesting part. A no-chance tile is not *safe* — a kanchan, a penchan, a tanki
 * or a shanpon can still be sitting on it — so it is capped rather than zeroed. Only two things
 * zero a tile: it is genbutsu, or it is an honour nobody else can be holding a copy of.
 */
export function dangerAgainst(
  kind: TileKind,
  threat: Threat,
  visible: TileCounts,
  model: DangerModel,
): number {
  if (threat.genbutsu.has(kind)) return SAFE;

  const unseen = unseenCopies(visible, kind);
  if (isHonorKind(kind)) {
    // An honour can only be waited on as a tanki or a shanpon, both of which need the opponent to
    // hold a copy. None left unseen and there is nothing to deal into.
    if (unseen === 0) return SAFE;
    if (model === 'none') return baseDanger(kind);
    if (unseen === 1) return 2;
    return baseDanger(kind);
  }

  let danger = baseDanger(kind);
  if (model === 'none') return danger;

  switch (sujiState(kind, threat.genbutsu)) {
    case 'full':
      // Both ryanmen that could catch it are dead; a kanchan, penchan or tanki still can.
      danger = Math.min(danger, 4);
      break;
    case 'half':
      danger = Math.min(danger, 8);
      break;
    default:
      break;
  }

  if (model === 'full') {
    const chances = ryanmenChances(kind, visible);
    if (chances === 0) danger = Math.min(danger, 3);
    else if (chances === 1) danger = Math.min(danger, 6);
    // A tile nobody can hold a copy of cannot be a shanpon or tanki either, which takes the
    // remaining kanchan/penchan risk down with it.
    if (unseen === 0) danger = Math.min(danger, 2);
  }

  return danger;
}

/**
 * Faces a riichi seat can never ron on.
 *
 * Its own pond, because a riichi hand is permanently furiten on anything it has discarded, plus
 * everything discarded by anybody after the declaration, because it passed on all of those.
 *
 * The "after the declaration" half is approximated from pond lengths: seats discard in turn order,
 * so seat *S*'s *k*-th discard follows the declarer's *k*-th when *S* sits later in the go-around.
 * A call skips a seat's turn and shifts the alignment by one, which can leave a tile out of the set
 * that really was passed — the error is always in the safe direction (a genbutsu tile treated as
 * unknown), never the dangerous one.
 */
export function genbutsuFor(view: PlayerView, threatSeat: Seat): Set<TileKind> {
  const declarer = view.players[threatSeat]!;
  const safe = new Set<TileKind>();
  for (const discard of declarer.discards) safe.add(tileStrToKind(discard.tile));

  const declaredAt = declarer.discards.findIndex((discard) => discard.riichiDeclaration);
  if (declaredAt < 0) return safe;

  const position = (seat: Seat): number => (seat - view.dealer + 4) % 4;
  for (const player of view.players) {
    if (player.seat === threatSeat) continue;
    const from = declaredAt + (position(player.seat) > position(threatSeat) ? 0 : 1);
    for (let index = from; index < player.discards.length; index++) {
      safe.add(tileStrToKind(player.discards[index]!.tile));
    }
  }
  return safe;
}

/** Every seat in riichi other than this one. */
export function threatsIn(view: PlayerView, mySeat: Seat): Threat[] {
  return view.players
    .filter((player) => player.seat !== mySeat && player.riichi !== null)
    .map((player) => ({ seat: player.seat, genbutsu: genbutsuFor(view, player.seat) }));
}

/**
 * The worst danger a tile carries across every live threat.
 *
 * Worst rather than summed: dealing in once is the outcome, and a tile that is genbutsu against
 * one riichi and unknown against another is as dangerous as the unknown one.
 */
export function dangerOf(
  kind: TileKind,
  threats: readonly Threat[],
  visible: TileCounts,
  model: DangerModel,
): number {
  let worst = SAFE;
  for (const threat of threats) {
    const danger = dangerAgainst(kind, threat, visible, model);
    if (danger > worst) worst = danger;
  }
  return worst;
}

/** A tile that is genbutsu against every live threat. What folding aims for. */
export function isFullySafe(kind: TileKind, threats: readonly Threat[]): boolean {
  return threats.every((threat) => threat.genbutsu.has(kind));
}
