/**
 * Everything `baseline_v1` derives from a `PlayerView`, computed once per decision.
 *
 * Spec: `docs/10-bots.md` §§2, 3.
 *
 * This is the only place the policy touches the wire form. Past it the code works in `TileKind`
 * and `TileCounts`, which is what lets it reuse the engine's shanten and wait analysis unchanged —
 * the same functions the rules run on, so a bot's idea of "tenpai" can never drift from the
 * engine's.
 *
 * Nothing here reads anything a human in the seat could not see. That is checkable by inspection:
 * a `PlayerView` is the only input.
 */

import { seatWind } from '@contracts/actions.js';
import {
  TILE_KIND_COUNT,
  YAOCHUU_KINDS,
  doraFromIndicatorKind,
  isHonorKind,
  isRedTileStr,
  isYaochuuKind,
  rankOfKind,
  tileStrToKind,
} from '@contracts/tiles.js';
import type { Seat, Wind } from '@contracts/actions.js';
import type { TileKind, TileStr } from '@contracts/tiles.js';
import type { PlayerView, PlayerViewSeat } from '@contracts/views.js';

import {
  chiitoiShanten,
  emptyCounts,
  kokushiShanten,
  shanten,
  unseenCopies,
  visibleCounts,
} from '@engine/index.js';
import type { TileCounts } from '@engine/index.js';

export interface BaselineContext {
  view: PlayerView;
  seat: Seat;
  me: PlayerViewSeat;
  /** Concealed tiles by kind, including the drawn tile. */
  counts: TileCounts;
  /** The drawn tile's kind, or `null` when the seat is not holding a draw. */
  drawnKind: TileKind | null;
  meldCount: number;
  isClosed: boolean;
  /** Every tile this seat can see, by kind — the denominator for ukeire and danger. */
  visible: TileCounts;
  /** Dora faces (indicator + 1), with duplicates when two indicators point at the same face. */
  doraKinds: readonly TileKind[];
  /** Dora + red fives held, counting melds. The hand's value floor. */
  doraCount: number;
  /** Shanten of the concealed tiles as they stand. */
  shanten: number;
  seatWind: Wind;
  roundWind: Wind;
  /** Kinds this seat has already discarded — its own furiten set. */
  myDiscardKinds: ReadonlySet<TileKind>;
  /** Live draws left. */
  wallRemaining: number;
}

/** Tiles a seat holds concealed, drawn tile included, in wire form. */
export function concealedOf(seatView: PlayerViewSeat): TileStr[] {
  const hand = seatView.hand ?? [];
  return seatView.drawn === null ? [...hand] : [...hand, seatView.drawn];
}

function countKinds(tiles: readonly TileStr[]): TileCounts {
  const counts = emptyCounts();
  for (const tile of tiles) counts[tileStrToKind(tile)]!++;
  return counts;
}

/** Dora faces from the revealed indicators. Duplicates are kept — two indicators are two dora. */
export function doraKindsOf(view: PlayerView): TileKind[] {
  return view.doraIndicators.map((indicator) => doraFromIndicatorKind(tileStrToKind(indicator)));
}

/**
 * Dora the seat holds: indicator dora across hand and melds, plus red fives.
 *
 * Ura is not counted — the seat cannot see it. That is the point: this number is what a human in
 * the seat would count, so a policy that folds on it folds for a reason the player could give.
 */
export function doraCountOf(view: PlayerView, seatView: PlayerViewSeat): number {
  const dora = doraKindsOf(view);
  const tiles = [...concealedOf(seatView), ...seatView.melds.flatMap((meld) => meld.tiles)];
  let count = 0;
  for (const tile of tiles) {
    if (isRedTileStr(tile)) count++;
    const kind = tileStrToKind(tile);
    for (const face of dora) if (face === kind) count++;
  }
  return count;
}

export function buildContext(view: PlayerView): BaselineContext {
  const seat = view.mySeat;
  if (seat === null) throw new RangeError('A bot policy needs a seated view');
  const me = view.players[seat]!;
  const concealed = concealedOf(me);
  const counts = countKinds(concealed);

  return {
    view,
    seat,
    me,
    counts,
    drawnKind: me.drawn === null ? null : tileStrToKind(me.drawn),
    meldCount: me.melds.length,
    isClosed: me.melds.every((meld) => meld.type === 'ankan'),
    visible: visibleCounts(view),
    doraKinds: doraKindsOf(view),
    doraCount: doraCountOf(view, me),
    shanten: shanten(counts, me.melds.length),
    seatWind: seatWind(seat, view.dealer),
    roundWind: view.round,
    myDiscardKinds: new Set(me.discards.map((discard) => tileStrToKind(discard.tile))),
    wallRemaining: view.wallRemaining,
  };
}

// ---------------------------------------------------------------------------
// Shared tile questions
// ---------------------------------------------------------------------------

/**
 * Faces that could possibly lower shanten, so the ukeire scan does not test all 34.
 *
 * A tile with no held neighbour within two ranks cannot join any block — blocks need two tiles —
 * so it cannot help a standard hand, and chiitoitsu needs a face the hand already holds. Kokushi is
 * the one form that wants a face the hand is empty of, and it can only be the form that decides the
 * hand's shanten when it is at least as good as the other two.
 *
 * The kokushi guard compares against chiitoitsu alone, which is a 34-slot count rather than a
 * search. That is a *superset* of the correct condition — `kokushi ≤ min(standard, chiitoi)` implies
 * `kokushi ≤ chiitoi` — so it can only scan a few faces it did not have to, never miss one.
 *
 * This is a hot path: the discard chooser runs a scan per shanten-tied candidate, several times per
 * turn, in a soak that plays millions of hands. Cutting it to the faces that matter took about a
 * third off the soak's runtime, and by construction it changes no answer — `discard.spec.ts` checks
 * that against a full 34-kind scan.
 */
export function improvementCandidates(counts: TileCounts, meldCount: number): TileKind[] {
  const kinds: TileKind[] = [];
  const wanted = new Uint8Array(TILE_KIND_COUNT);

  for (let kind = 0; kind < TILE_KIND_COUNT; kind++) {
    if (counts[kind]! === 0) continue;
    wanted[kind] = 1;
    if (isHonorKind(kind)) continue;
    const rank = rankOfKind(kind);
    for (let step = 1; step <= 2; step++) {
      if (rank - step >= 1) wanted[kind - step] = 1;
      if (rank + step <= 9) wanted[kind + step] = 1;
    }
  }

  // A called meld rules kokushi out entirely, and both forms report `SHANTEN_UNREACHABLE` there,
  // so the comparison would be true and the scan wasted.
  if (meldCount === 0 && kokushiShanten(counts, 0) <= chiitoiShanten(counts, 0)) {
    for (const kind of YAOCHUU_KINDS) wanted[kind] = 1;
  }

  for (let kind = 0; kind < TILE_KIND_COUNT; kind++) if (wanted[kind] === 1) kinds.push(kind);
  return kinds;
}

/**
 * Tiles that would improve the hand, and how many of them are left.
 *
 * The engine's shanten is the yardstick: a kind counts as ukeire when drawing it lowers shanten.
 * Copies already visible anywhere on the table are excluded, which is what makes this a count of
 * *reachable* improvements rather than a count of faces.
 */
export function ukeire(
  counts: TileCounts,
  meldCount: number,
  visible: TileCounts,
): { kinds: TileKind[]; tiles: number } {
  const current = shanten(counts, meldCount);
  const kinds: TileKind[] = [];
  let tiles = 0;
  for (const kind of improvementCandidates(counts, meldCount)) {
    const left = unseenCopies(visible, kind);
    if (left === 0) continue;
    counts[kind]!++;
    const improved = shanten(counts, meldCount) < current;
    counts[kind]!--;
    if (improved) {
      kinds.push(kind);
      tiles += left;
    }
  }
  return { kinds, tiles };
}

/** A cheap "how loose is this tile" ordering used to break ties: yaochuu go first. */
export function isolationRank(counts: TileCounts, kind: TileKind): number {
  if (isYaochuuKind(kind)) return counts[kind]! >= 2 ? 1 : 0;
  return 2;
}
