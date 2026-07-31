/**
 * `legalActions()` — exactly what a seat may do right now.
 *
 * Spec: `docs/01-ruleset.md` §§5–8; `docs/03-domain-model.md` §5; `docs/04-game-engine.md` §3.
 *
 * This is where most of the rules live. `applyAction()` re-validates against this list rather than
 * trusting its caller, so an action that is not returned here can never be performed — which is
 * also how yakuless wins are prevented: a `ron` that would score nothing is simply never offered.
 */

import { SEATS, seatWind } from '@contracts/actions.js';
import {
  TILE_KIND_COUNT,
  YAOCHUU_KINDS,
  isHonorKind,
  isRedTileId,
  isYaochuuKind,
  kindOf,
  kindOfSuitRank,
  rankOfKind,
  suitOfKind,
} from '@contracts/tiles.js';
import type { Seat } from '@contracts/actions.js';
import type { TileId, TileKind } from '@contracts/tiles.js';

import { toCounts } from './parse/counts.js';
import { decompose } from './parse/decompose.js';
import { shanten } from './parse/shanten.js';
import { isComplete, isTenpai, waits } from './parse/waits.js';
import type { WinContext } from './score/context.js';
import { scoreWin } from './score/score.js';
import type { ScoreResult } from './score/score.js';
import { concealedCounts, handOf, seatToLeftOf, wallRemaining } from './state.js';
import type { EngineAction, GameState, PlayerHand } from './state.js';
import { doraIndicators, uraIndicators } from './wall.js';

/** Minimum live tiles for a riichi declaration to be legal. */
export const RIICHI_MIN_WALL = 4;
/** Minimum points a player needs to put a stick down. */
export const RIICHI_MIN_POINTS = 1000;
/** Distinct terminal/honour kinds needed to abort with kyuushuu kyuuhai. */
export const KYUUSHU_MIN_KINDS = 9;

/**
 * Build the scoring context for a prospective win.
 *
 * Shared by `legalActions()` and `applyAction()` on purpose: the hand that is offered must be the
 * hand that is scored, or a player can be shown a `ron` that then evaluates to nothing.
 */
export function buildWinContext(
  state: GameState,
  seat: Seat,
  winningTile: TileId,
  isTsumo: boolean,
  opts: { isChankan?: boolean } = {},
): WinContext {
  const hand = handOf(state, seat);
  const remaining = wallRemaining(state);
  const firstDrawOfHand = state.turnCounter === 1;
  const untouched = state.firstGoAroundIntact && hand.discards.length === 0;

  return {
    isTsumo,
    seatWind: seatWind(seat, state.dealerSeat),
    roundWind: state.round,
    riichi: hand.riichi === null ? 'none' : hand.riichi.isDouble ? 'double' : 'riichi',
    ippatsu: hand.riichi?.ippatsuLive === true,
    // Haitei is the last *live* tile; a replacement tile scores rinshan instead.
    isHaitei: isTsumo && remaining === 0 && !state.lastDrawWasRinshan,
    isHoutei: !isTsumo && remaining === 0,
    isRinshan: isTsumo && state.lastDrawWasRinshan,
    isChankan: opts.isChankan === true,
    isTenhou: isTsumo && seat === state.dealerSeat && firstDrawOfHand,
    isChiihou: isTsumo && seat !== state.dealerSeat && untouched && !state.lastDrawWasRinshan,
    winningTile,
    doraIndicators: doraIndicators(state.wall),
    uraIndicators: uraIndicators(state.wall),
  };
}

/** Score a prospective win, or `null` when it is not a legal one. */
export function evaluateWin(
  state: GameState,
  seat: Seat,
  winningTile: TileId,
  isTsumo: boolean,
  opts: { isChankan?: boolean } = {},
): ScoreResult | null {
  const hand = handOf(state, seat);
  if (hand.cannotWin) return null;
  const concealed = isTsumo ? hand.concealed : [...hand.concealed, winningTile];
  // Shape check first. `legalActions` asks this question of three seats on every discard, and the
  // answer is almost always no; the full decomposition is far too expensive to reach for each time.
  if (!isComplete(toCounts(concealed), hand.melds.length)) return null;
  return scoreWin(
    { concealed, melds: hand.melds },
    buildWinContext(state, seat, winningTile, isTsumo, opts),
    state.config,
  );
}

/** Furiten blocks ron, never tsumo. Temporary and permanent are both disqualifying. */
export function isFuriten(hand: PlayerHand): boolean {
  return hand.isFuriten || hand.isTemporaryFuriten;
}

/** The winning tiles of the 13-tile form of this hand. */
export function handWaits(hand: PlayerHand): TileKind[] {
  return waits(concealedCounts(hand), hand.melds.length);
}

/**
 * Recompute permanent furiten from the seat's own discards.
 *
 * Called after every change to the wait — a discard, a call, a kan — because a hand that switches
 * waits onto a tile it threw away three turns ago is furiten from that moment on.
 */
export function refreshFuriten(state: GameState, seat: Seat): void {
  const hand = handOf(state, seat);
  const wait = new Set(handWaits(hand));
  if (wait.size === 0) {
    // Not tenpai: permanent furiten cannot apply, but a riichi hand keeps whatever it had.
    if (hand.riichi === null) hand.isFuriten = false;
    return;
  }
  const hit = hand.discards.some((discard) => wait.has(kindOf(discard.tile)));
  if (hit) hand.isFuriten = true;
  else if (hand.riichi === null) hand.isFuriten = false;
}

// ---------------------------------------------------------------------------
// Individual legality checks
// ---------------------------------------------------------------------------

/** Distinct tiles the seat may discard, honouring riichi lock and kuikae. */
export function legalDiscards(state: GameState, seat: Seat): TileId[] {
  const hand = handOf(state, seat);
  const forbidden = new Set(hand.forbiddenDiscards);

  // A riichi hand is locked: the drawn tile and nothing else.
  if (hand.riichi !== null && hand.drawn !== null) {
    return forbidden.has(kindOf(hand.drawn)) ? [] : [hand.drawn];
  }

  const seen = new Set<string>();
  const out: TileId[] = [];
  for (const tile of hand.concealed) {
    const kind = kindOf(tile);
    if (forbidden.has(kind)) continue;
    // One representative per kind, with two deliberate exceptions. A red five is a genuinely
    // different choice from its ordinary twin. And the *drawn* copy is offered separately from an
    // identical one already in hand, because throwing the tile you just drew is a tsumogiri and
    // throwing its twin is a tedashi — opponents read those differently, so a player must be able
    // to say which they meant.
    const key = `${String(kind)}:${isRedTileId(tile) ? 'r' : 'n'}:${tile === hand.drawn ? 'd' : 'h'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tile);
  }
  return out;
}

/** Kinds that would leave the hand tenpai if discarded — the only riichi declarations allowed. */
export function riichiDiscards(state: GameState, seat: Seat): TileId[] {
  const hand = handOf(state, seat);
  if (!canDeclareRiichiAtAll(state, seat)) return [];
  // A 14-tile hand can riichi only if some discard leaves it tenpai, which needs shanten 0 — or
  // **below**: a hand that is already complete has shanten −1, and declining the win to declare
  // riichi instead is legal and sometimes correct (`docs/01-ruleset.md` §6 asks only that the hand
  // be tenpai *after* the discard). One search settles it; without this guard the loop below runs a
  // full tenpai check per tile on every turn of every hand.
  if (shanten(concealedCounts(hand), hand.melds.length) > 0) return [];

  const out: TileId[] = [];
  for (const tile of legalDiscards(state, seat)) {
    const counts = concealedCounts(hand);
    counts[kindOf(tile)]!--;
    if (isTenpai(counts, hand.melds.length)) out.push(tile);
  }
  return out;
}

/** Everything riichi needs except "some discard leaves me tenpai". */
function canDeclareRiichiAtAll(state: GameState, seat: Seat): boolean {
  const hand = handOf(state, seat);
  if (hand.riichi !== null) return false;
  if (!hand.isMenzen) return false;
  if (state.scores[seat] < RIICHI_MIN_POINTS) return false;
  if (wallRemaining(state) < RIICHI_MIN_WALL) return false;
  return true;
}

/**
 * Ankan legality, including the strict riichi conditions.
 *
 * While in riichi the kan must be of the tile just drawn, and it must leave the wait untouched —
 * checked by comparing wait sets, not by the "same tile" shortcut. On top of that the kanned tile
 * must form a concealed triplet in **every** reading of every winning hand, so that the kan cannot
 * quietly repurpose a tile the hand was using as part of a run.
 */
export function ankanKinds(state: GameState, seat: Seat): TileKind[] {
  const hand = handOf(state, seat);
  if (wallRemaining(state) <= 0) return [];
  if (state.kanCount >= 4 && !onlyKanner(state, seat)) {
    // A fifth kan is still declarable — it simply aborts the hand — but four kans spread across
    // the table have already ended it, so nothing more can be declared.
    return [];
  }

  const counts = concealedCounts(hand);
  const out: TileKind[] = [];
  for (let kind = 0; kind < TILE_KIND_COUNT; kind++) {
    if (counts[kind]! < 4) continue;
    if (hand.riichi !== null && !ankanAllowedInRiichi(state, seat, kind)) continue;
    out.push(kind);
  }
  return out;
}

function ankanAllowedInRiichi(state: GameState, seat: Seat, kind: TileKind): boolean {
  const hand = handOf(state, seat);
  if (hand.drawn === null || kindOf(hand.drawn) !== kind) return false;

  const before = new Set(handWaitsWithout(hand, hand.drawn));
  const counts = concealedCounts(hand);
  counts[kind]! -= 4;
  const after = new Set(waits(counts, hand.melds.length + 1));
  if (before.size !== after.size) return false;
  for (const tile of before) if (!after.has(tile)) return false;

  // Every reading of every winning hand must use the kanned tile as a concealed triplet.
  const probe = concealedCounts(hand);
  for (const wait of after) {
    probe[wait]!++;
    const readings = decompose(probe, hand.melds);
    probe[wait]!--;
    for (const reading of readings) {
      const usesAsTriplet = reading.blocks.some(
        (block) => block.kind === kind && (block.type === 'koutsu' || block.type === 'kantsu'),
      );
      if (!usesAsTriplet) return false;
    }
  }
  return true;
}

/**
 * The waits of the seat's 13-tile form, whether or not it is holding a draw.
 *
 * `handWaits` answers for the hand exactly as it stands, so a seat holding 14 tiles gets `[]` —
 * correct, because a 15-tile hand completes nothing. What a player means by *"what am I waiting
 * on"* is the 13-tile question, and between drawing and discarding the honest answer is the wait
 * they keep by tsumogiri. That is what the view reports, and it is why the display does not blink
 * out for the seconds a player spends deciding.
 */
export function tenpaiWaits(hand: PlayerHand): TileKind[] {
  return hand.drawn === null ? handWaits(hand) : handWaitsWithout(hand, hand.drawn);
}

/** Waits of the hand with `tile` removed — the 13-tile form while holding a draw. */
function handWaitsWithout(hand: PlayerHand, tile: TileId): TileKind[] {
  const counts = toCounts(hand.concealed);
  counts[kindOf(tile)]!--;
  return waits(counts, hand.melds.length);
}

/** True when every kan declared so far belongs to `seat` — the suukaikan exemption. */
function onlyKanner(state: GameState, seat: Seat): boolean {
  return state.kansBySeat[seat] === state.kanCount;
}

/** Tiles in hand that could be added to one of this seat's existing pons. */
export function shouminkanTiles(state: GameState, seat: Seat): TileId[] {
  const hand = handOf(state, seat);
  if (hand.riichi !== null) return [];
  if (wallRemaining(state) <= 0) return [];
  if (state.kanCount >= 4 && !onlyKanner(state, seat)) return [];

  const ponKinds = new Set(
    hand.melds.filter((meld) => meld.type === 'pon').map((meld) => kindOf(meld.tiles[0]!)),
  );
  return hand.concealed.filter((tile) => ponKinds.has(kindOf(tile)));
}

/** Nine or more distinct terminal/honour kinds, on this seat's untouched first draw. */
export function canKyuushu(state: GameState, seat: Seat): boolean {
  const hand = handOf(state, seat);
  if (!state.firstGoAroundIntact) return false;
  if (hand.discards.length > 0) return false;
  if (hand.melds.length > 0) return false;
  const counts = concealedCounts(hand);
  let distinct = 0;
  for (const kind of YAOCHUU_KINDS) if (counts[kind]! > 0) distinct++;
  return distinct >= KYUUSHU_MIN_KINDS;
}

/** The two-tile combinations from hand that would complete a chi on `tile`. */
export function chiCombinations(hand: PlayerHand, tile: TileId): [TileId, TileId][] {
  const kind = kindOf(tile);
  if (isHonorKind(kind)) return [];
  const suit = suitOfKind(kind);
  const rank = rankOfKind(kind);

  const held = (r: number): TileId[] =>
    r < 1 || r > 9 ? [] : hand.concealed.filter((t) => kindOf(t) === kindOfSuitRank(suit, r));

  const out: [TileId, TileId][] = [];
  // The called tile can sit at the bottom, middle or top of the run.
  for (const [a, b] of [
    [rank - 2, rank - 1],
    [rank - 1, rank + 1],
    [rank + 1, rank + 2],
  ] as const) {
    for (const first of held(a)) {
      for (const second of held(b)) {
        if (first === second) continue;
        out.push([first, second]);
      }
    }
  }
  return out;
}

/** Kinds the seat must not discard after calling — kuikae. */
export function kuikaeKinds(
  calledTile: TileId,
  fromHand: readonly TileId[],
  isChi: boolean,
): TileKind[] {
  const called = kindOf(calledTile);
  if (!isChi) return [called];

  const kinds = [called, ...fromHand.map(kindOf)].sort((a, b) => a - b);
  const low = kinds[0]!;
  const forbidden = [called];
  const rank = rankOfKind(low);
  const suit = suitOfKind(low);
  if (called === low && rank + 3 <= 9) forbidden.push(kindOfSuitRank(suit, rank + 3));
  if (called === low + 2 && rank - 1 >= 1) forbidden.push(kindOfSuitRank(suit, rank - 1));
  return forbidden;
}

/** Would this chi leave the caller with nothing they are allowed to discard? */
function chiLeavesNoDiscard(hand: PlayerHand, tile: TileId, pair: [TileId, TileId]): boolean {
  const forbidden = new Set(kuikaeKinds(tile, pair, true));
  const remaining = hand.concealed.filter((t) => t !== pair[0] && t !== pair[1]);
  return remaining.every((t) => forbidden.has(kindOf(t)));
}

// ---------------------------------------------------------------------------
// legalActions
// ---------------------------------------------------------------------------

function discardActions(state: GameState, seat: Seat): EngineAction[] {
  const out: EngineAction[] = [];
  for (const tile of legalDiscards(state, seat)) out.push({ type: 'discard', tile });
  for (const tile of riichiDiscards(state, seat)) out.push({ type: 'discard', tile, riichi: true });
  return out;
}

function turnActions(state: GameState, seat: Seat): EngineAction[] {
  const hand = handOf(state, seat);
  const out: EngineAction[] = discardActions(state, seat);

  if (hand.drawn !== null) {
    const win = evaluateWin(state, seat, hand.drawn, true);
    if (win !== null) out.push({ type: 'tsumo' });
  }

  for (const kind of ankanKinds(state, seat)) out.push({ type: 'ankan', kind });
  for (const tile of shouminkanTiles(state, seat)) out.push({ type: 'shouminkan', tile });
  if (canKyuushu(state, seat)) out.push({ type: 'kyuushu' });

  out.push({ type: 'auto-discard' });
  return out;
}

function callActions(state: GameState, seat: Seat): EngineAction[] {
  const pending = state.pendingDiscard;
  if (pending === null || pending.seat === seat) return [];
  if (pending.responses[seat] !== null && pending.responses[seat] !== undefined) return [];

  const hand = handOf(state, seat);
  const tile = pending.tile;
  const kind = kindOf(tile);
  const out: EngineAction[] = [];

  if (!isFuriten(hand) && evaluateWin(state, seat, tile, false) !== null) {
    out.push({ type: 'ron' });
  }

  // After the last live tile there is no draw to follow a call, so only ron remains.
  const canTakeTiles = hand.riichi === null && wallRemaining(state) > 0;
  if (canTakeTiles) {
    const copies = hand.concealed.filter((t) => kindOf(t) === kind);
    if (copies.length >= 3 && (state.kanCount < 4 || onlyKanner(state, seat))) {
      out.push({ type: 'daiminkan' });
    }
    if (copies.length >= 2) {
      // Distinct pon choices: which two copies, since a red five changes the hand's value.
      const seen = new Set<string>();
      for (let i = 0; i < copies.length; i++) {
        for (let j = i + 1; j < copies.length; j++) {
          const pair: [TileId, TileId] = [copies[i]!, copies[j]!];
          const key = pair.map((t) => (isRedTileId(t) ? 'r' : 'n')).join('');
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ type: 'pon', tiles: pair });
        }
      }
    }
    if (seat === seatToLeftOf(pending.seat)) {
      const seen = new Set<string>();
      for (const pair of chiCombinations(hand, tile)) {
        if (chiLeavesNoDiscard(hand, tile, pair)) continue;
        const key = pair
          .map((t) => `${String(kindOf(t))}${isRedTileId(t) ? 'r' : ''}`)
          .sort()
          .join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ type: 'chi', tiles: pair });
      }
    }
  }

  if (out.length > 0) out.push({ type: 'pass' });
  return out;
}

function chankanActions(state: GameState, seat: Seat): EngineAction[] {
  const pending = state.pendingKan;
  if (pending === null || pending.seat === seat) return [];
  if (pending.responses[seat] !== null && pending.responses[seat] !== undefined) return [];

  const hand = handOf(state, seat);
  if (isFuriten(hand)) return [];
  if (evaluateWin(state, seat, pending.tile, false, { isChankan: true }) === null) return [];
  return [{ type: 'ron' }, { type: 'pass' }];
}

/**
 * Every action `seat` may take right now. An empty list means it is not their move.
 *
 * The order is stable — discards, then wins, then calls, then pass — so the client can render an
 * action bar whose buttons do not move under the player's finger between prompts.
 */
export function legalActions(state: GameState, seat: Seat): EngineAction[] {
  switch (state.phase) {
    case 'awaiting-draw':
      return state.turn === seat ? [{ type: 'draw' }] : [];
    case 'awaiting-discard':
      return state.turn === seat ? turnActions(state, seat) : [];
    case 'awaiting-calls':
      return callActions(state, seat);
    case 'awaiting-chankan':
      return chankanActions(state, seat);
    case 'waiting':
    case 'hand-start':
    case 'hand-end':
    case 'game-end':
      return [];
  }
}

/** Seats with at least one legal response to the open window, in seat order. */
export function eligibleResponders(state: GameState): Seat[] {
  return SEATS.filter((seat) => {
    if (state.phase === 'awaiting-calls') return callActions(state, seat).length > 0;
    if (state.phase === 'awaiting-chankan') return chankanActions(state, seat).length > 0;
    return false;
  });
}

/** Whether a hand is worth anything at the exhaustive draw's tenpai reveal. */
export function isTenpaiHand(hand: PlayerHand): boolean {
  return isTenpai(toCounts(hand.concealed), hand.melds.length);
}

/** Nagashi mangan: every discard a terminal or honour, and none of them called. */
export function hasNagashi(hand: PlayerHand): boolean {
  if (hand.discards.length === 0) return false;
  return hand.discards.every(
    (discard) => discard.calledBy === null && isYaochuuKind(kindOf(discard.tile)),
  );
}
