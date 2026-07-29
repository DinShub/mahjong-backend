/**
 * `GameState` — construction, queries and invariants.
 *
 * Spec: `docs/03-domain-model.md` §§3, 4, 8; `docs/04-game-engine.md` §3.
 *
 * One deliberate difference from the domain doc: `PlayerHand.concealed` holds **every** concealed
 * tile including the one just drawn, and `drawn` is a marker pointing at it rather than a separate
 * store. Analysis then never has to remember to union the two, which is the kind of omission that
 * produces a hand that is tenpai on paper and not in the engine. Tsumogiri rendering still works —
 * it only needs to know *which* tile was drawn.
 */

import { SEATS, STANDARD_RULES, seatWind } from '@contracts/actions.js';
import { TILE_COUNT, kindOf } from '@contracts/tiles.js';
import type { RuleConfig, RyuukyokuReason, Seat, Wind } from '@contracts/actions.js';
import type { TileId, TileKind } from '@contracts/tiles.js';

import { isOpenMeld } from './meld.js';
import type { Meld } from './meld.js';
import { toCounts } from './parse/counts.js';
import type { TileCounts } from './parse/counts.js';
import type { ScoreResult } from './score/score.js';
import { buildWall, dealToSeats, liveRemaining } from './wall.js';
import type { Wall } from './wall.js';

export type GamePhase =
  | 'waiting'
  | 'hand-start'
  | 'awaiting-draw'
  | 'awaiting-discard'
  | 'awaiting-calls'
  | 'awaiting-chankan'
  | 'hand-end'
  | 'game-end';

export interface Discard {
  tile: TileId;
  /** Discarded straight after drawing. */
  tsumogiri: boolean;
  /** The riichi declaration discard — rendered rotated. */
  riichiDeclaration: boolean;
  /** Set when someone calls it. Matters for nagashi mangan. */
  calledBy: Seat | null;
}

export interface RiichiState {
  /** Global turn counter at declaration. */
  declaredOnTurn: number;
  isDouble: boolean;
  /** Cleared by any call, and by this player's own next discard. */
  ippatsuLive: boolean;
}

export interface PlayerHand {
  /** Every concealed tile, sorted, **including** `drawn`. */
  concealed: TileId[];
  /** The tile just drawn, or `null`. It is also present in `concealed`. */
  drawn: TileId | null;
  melds: Meld[];
  discards: Discard[];
  riichi: RiichiState | null;
  /** Permanent furiten: one of my winning tiles is in my own discards. */
  isFuriten: boolean;
  /** Cleared on my next draw. */
  isTemporaryFuriten: boolean;
  /** No open melds; an ankan keeps this true. */
  isMenzen: boolean;
  /** Kinds this seat may not discard right now — kuikae after a chi or pon. */
  forbiddenDiscards: TileKind[];
  /** Set by an illegal-action penalty. v1 has no chombo, so it is never set. */
  cannotWin: boolean;
}

/** An open decision window over a discard. */
export interface PendingDiscard {
  /** Who discarded. */
  seat: Seat;
  tile: TileId;
  /** Seats with at least one legal call. */
  eligible: Seat[];
  /** Index === seat. `null` while a response is outstanding. */
  responses: (EngineAction | null)[];
  /** The discard declared riichi; the declaration is only accepted once this window closes. */
  isRiichiDeclaration: boolean;
}

/** A shouminkan announcement, open to robbery. */
export interface PendingKan {
  seat: Seat;
  tile: TileId;
  meldIndex: number;
  eligible: Seat[];
  responses: (EngineAction | null)[];
}

export interface AgariWinner {
  seat: Seat;
  from: Seat;
  result: ScoreResult;
  liableSeat: Seat | null;
}

export type HandOutcome =
  | { kind: 'agari'; winners: AgariWinner[]; scoreDeltas: number[] }
  | {
      kind: 'ryuukyoku';
      reason: RyuukyokuReason;
      tenpai: boolean[];
      nagashi: Seat[];
      scoreDeltas: number[];
    };

export interface GameState {
  config: RuleConfig;
  seed: string;
  phase: GamePhase;

  // --- Game scope ---
  /** 0-based index of the hand within the game; also the wall's RNG stream. */
  handIndex: number;
  round: Wind;
  /** 1…4 within the round. */
  kyoku: number;
  honba: number;
  /** Sticks on the table. */
  riichiSticks: number;
  dealerSeat: Seat;
  scores: [number, number, number, number];
  /** Set once the game is over. */
  gameOver: boolean;

  // --- Hand scope ---
  wall: Wall;
  hands: [PlayerHand, PlayerHand, PlayerHand, PlayerHand];
  turn: Seat;
  pendingDiscard: PendingDiscard | null;
  pendingKan: PendingKan | null;
  /** No call has interrupted the first go-around — gates double riichi, chiihou, suufon renda. */
  firstGoAroundIntact: boolean;
  /** Kans declared this hand, by any player. */
  kanCount: number;
  /** Index === seat. Used for the suukaikan exemption when all four kans are one player's. */
  kansBySeat: [number, number, number, number];
  /**
   * Minkan / shouminkan dora indicators owed but not yet flipped.
   *
   * A count rather than a flag: a player may declare a second kan off their replacement tile
   * before discarding, and both kans owe a dora. The debt is settled at the caller's next action —
   * their discard, or the next kan if they declare one first.
   */
  pendingKanDora: number;
  lastDrawWasRinshan: boolean;
  /** Increments on every draw; `RiichiState.declaredOnTurn` refers to it. */
  turnCounter: number;
  /** Riichi declarations accepted this hand — four triggers suucha riichi. */
  riichiDeclarations: number;
  /** How the hand ended, once it has. */
  outcome: HandOutcome | null;
}

/** The engine's action vocabulary. Physical `TileId`s; the gateway converts from `TileStr`. */
export type EngineAction =
  | { type: 'draw' }
  | { type: 'discard'; tile: TileId; riichi?: boolean }
  | { type: 'chi'; tiles: [TileId, TileId] }
  | { type: 'pon'; tiles: [TileId, TileId] }
  | { type: 'daiminkan' }
  | { type: 'shouminkan'; tile: TileId }
  | { type: 'ankan'; kind: TileKind }
  | { type: 'tsumo' }
  | { type: 'ron' }
  | { type: 'kyuushu' }
  | { type: 'pass' }
  | { type: 'auto-discard' };

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

export function newPlayerHand(): PlayerHand {
  return {
    concealed: [],
    drawn: null,
    melds: [],
    discards: [],
    riichi: null,
    isFuriten: false,
    isTemporaryFuriten: false,
    isMenzen: true,
    forbiddenDiscards: [],
    cannotWin: false,
  };
}

/** A game before its first hand is dealt. `startHand()` in `apply.ts` deals. */
export function createGameState(seed: string, config: RuleConfig = STANDARD_RULES): GameState {
  return {
    config,
    seed,
    phase: 'waiting',
    handIndex: 0,
    round: 0,
    kyoku: 1,
    honba: 0,
    riichiSticks: 0,
    dealerSeat: 0,
    scores: [
      config.startingPoints,
      config.startingPoints,
      config.startingPoints,
      config.startingPoints,
    ],
    gameOver: false,
    wall: buildWall(seed, 0),
    hands: [newPlayerHand(), newPlayerHand(), newPlayerHand(), newPlayerHand()],
    turn: 0,
    pendingDiscard: null,
    pendingKan: null,
    firstGoAroundIntact: true,
    kanCount: 0,
    kansBySeat: [0, 0, 0, 0],
    pendingKanDora: 0,
    lastDrawWasRinshan: false,
    turnCounter: 0,
    riichiDeclarations: 0,
    outcome: null,
  };
}

/**
 * Reset the hand-scoped fields and deal. Game-scoped fields are left alone.
 *
 * `wall` overrides the seeded wall. Only the conformance replay passes it: an imported Tenhou log
 * fixes which physical tile went where, and that arrangement cannot be reached from any seed.
 */
export function dealHand(state: GameState, wall?: Wall): void {
  state.wall = wall ?? buildWall(state.seed, state.handIndex);
  const dealt = dealToSeats(state.wall, state.dealerSeat);
  state.hands = [newPlayerHand(), newPlayerHand(), newPlayerHand(), newPlayerHand()];
  for (const seat of SEATS) {
    state.hands[seat].concealed = dealt[seat].slice().sort((a, b) => a - b);
  }
  state.turn = state.dealerSeat;
  state.phase = 'awaiting-draw';
  state.pendingDiscard = null;
  state.pendingKan = null;
  state.firstGoAroundIntact = true;
  state.kanCount = 0;
  state.kansBySeat = [0, 0, 0, 0];
  state.pendingKanDora = 0;
  state.lastDrawWasRinshan = false;
  state.turnCounter = 0;
  state.riichiDeclarations = 0;
  state.outcome = null;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function handOf(state: GameState, seat: Seat): PlayerHand {
  return state.hands[seat];
}

/** Counts of the concealed tiles only — what shanten and waits consume. */
export function concealedCounts(hand: PlayerHand): TileCounts {
  return toCounts(hand.concealed);
}

/** Concealed tiles plus every meld tile — the whole hand, for tile-based yaku and dora. */
export function allTilesOf(hand: PlayerHand): TileId[] {
  return [...hand.concealed, ...hand.melds.flatMap((meld) => meld.tiles)];
}

export function seatWindOf(state: GameState, seat: Seat): Wind {
  return seatWind(seat, state.dealerSeat);
}

export function isDealer(state: GameState, seat: Seat): boolean {
  return seat === state.dealerSeat;
}

/** The seat whose turn comes after `seat`, counter-clockwise. */
export function nextSeat(seat: Seat): Seat {
  return ((seat + 1) % 4) as Seat;
}

/** The player to `seat`'s left — the only one who may call chi from them. */
export function seatToLeftOf(seat: Seat): Seat {
  return ((seat + 1) % 4) as Seat;
}

/** Concealed tiles the hand should hold right now: 13 minus 3 per meld, +1 while holding a draw. */
export function expectedConcealedCount(hand: PlayerHand, holdingDraw: boolean): number {
  return 13 - 3 * hand.melds.length + (holdingDraw ? 1 : 0);
}

/** Live draws left. Zero means the next attempt to draw ends the hand. */
export function wallRemaining(state: GameState): number {
  return liveRemaining(state.wall);
}

// ---------------------------------------------------------------------------
// Invariants
// ---------------------------------------------------------------------------

export class InvariantError extends Error {}

/**
 * The cheap structural checks of `docs/03-domain-model.md` §8.
 *
 * They catch essentially every class of state-corruption bug, so they run on every action outside
 * production and as explicit tests in CI. Each one has cost someone a day somewhere.
 */
export function assertInvariants(state: GameState): void {
  const seen = new Uint8Array(TILE_COUNT);

  const claim = (tile: TileId, where: string): void => {
    if (seen[tile] === 1)
      throw new InvariantError(`Tile ${String(tile)} is in two places (${where})`);
    seen[tile] = 1;
  };

  for (const seat of SEATS) {
    const hand = state.hands[seat];
    for (const tile of hand.concealed) claim(tile, `seat ${String(seat)} hand`);
    for (const meld of hand.melds) {
      for (const tile of meld.tiles) claim(tile, `seat ${String(seat)} meld`);
    }
    for (const discard of hand.discards) {
      // A called discard stays in the pond as a record — the client renders the gap without
      // reflowing, and nagashi mangan needs to know the tile was taken. The physical tile now
      // lives in the caller's meld, so only uncalled discards are claimed here.
      if (discard.calledBy === null) claim(discard.tile, `seat ${String(seat)} pond`);
    }

    if (hand.drawn !== null && !hand.concealed.includes(hand.drawn)) {
      throw new InvariantError(`Seat ${String(seat)} drew a tile it does not hold`);
    }

    const size = hand.concealed.length + 3 * hand.melds.length;
    if (size !== 13 && size !== 14) {
      throw new InvariantError(`Seat ${String(seat)} holds ${String(size)} tiles`);
    }

    const menzen = hand.melds.every((meld) => !isOpenMeld(meld));
    if (hand.isMenzen !== menzen) {
      throw new InvariantError(`Seat ${String(seat)} menzen flag disagrees with its melds`);
    }
  }

  // The wall keeps everything nobody has taken; anything not claimed above must still be in it.
  for (let index = 0; index < TILE_COUNT; index++) {
    const tile = state.wall.tiles[index]!;
    const taken = seen[tile] === 1;
    const isDealtOrDrawn = index < state.wall.drawIndex;
    const isRinshan = index >= TILE_COUNT - 14 && index < TILE_COUNT - 14 + state.wall.rinshanDrawn;
    if (taken && !isDealtOrDrawn && !isRinshan) {
      throw new InvariantError(`Tile ${String(tile)} is held but was never drawn`);
    }
  }

  const total = state.scores.reduce((sum, score) => sum + score, 0) + state.riichiSticks * 1000;
  const expected = state.config.startingPoints * 4;
  if (total !== expected) {
    throw new InvariantError(`Points leaked: ${String(total)} !== ${String(expected)}`);
  }
}

/** Kinds of the tiles a hand holds concealed — used by furiten and wait checks. */
export function concealedKinds(hand: PlayerHand): TileKind[] {
  return hand.concealed.map(kindOf);
}
