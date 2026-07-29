/**
 * Shared helpers for engine tests.
 *
 * Not part of the shipped build (`tsconfig.build.json` excludes it) and not counted in coverage.
 * It lives beside the engine rather than under `test/` so that specs can import it by the same
 * relative paths they use for everything else, and because M2's bot harness will want it too.
 */

import { SEATS, STANDARD_RULES } from '@contracts/actions.js';
import type { GameEvent, RuleConfig, Seat } from '@contracts/actions.js';
import type { TileId } from '@contracts/tiles.js';

import { applyAction, startHand } from './apply.js';
import { legalActions } from './legal.js';
import { parseHand, parseTileGroups, parseTiles } from './notation.js';
import type { Meld } from './meld.js';
import type { WinContext } from './score/context.js';
import { scoreWin } from './score/score.js';
import type { ScoreResult, WinningHand } from './score/score.js';
import { createGameState } from './state.js';
import type { EngineAction, GameState } from './state.js';
import { dealToSeats, wallFromTiles } from './wall.js';

export interface ParsedWin {
  hand: WinningHand;
  winningTile: TileId;
  melds: Meld[];
}

/**
 * Read `"123m456p789s11z2z +2z"` into the shape `scoreWin` wants.
 *
 * The winning tile must be present: a hand fixture without `+` is a 13-tile hand and cannot be
 * scored, and silently scoring it as 14 would hide the mistake.
 */
export function parseWin(notation: string): ParsedWin {
  const parsed = parseHand(notation);
  if (parsed.winningTile === null) {
    throw new SyntaxError(`Fixture has no winning tile (use '+'): ${notation}`);
  }
  return {
    hand: {
      concealed: [...parsed.concealed, parsed.winningTile],
      melds: parsed.melds,
    },
    winningTile: parsed.winningTile,
    melds: parsed.melds,
  };
}

/** A `WinContext` with everyday defaults: non-dealer East round, ron, no riichi, no dora. */
export function ctxFor(winningTile: TileId, overrides: Partial<WinContext> = {}): WinContext {
  return {
    isTsumo: false,
    seatWind: 1,
    roundWind: 0,
    riichi: 'none',
    ippatsu: false,
    isHaitei: false,
    isHoutei: false,
    isRinshan: false,
    isChankan: false,
    isTenhou: false,
    isChiihou: false,
    winningTile,
    doraIndicators: [],
    uraIndicators: [],
    ...overrides,
  };
}

/** Parse and score in one step. Returns `null` for a hand that is not a legal win. */
export function score(
  notation: string,
  overrides: Partial<WinContext> = {},
  rules: RuleConfig = STANDARD_RULES,
): ScoreResult | null {
  const { hand, winningTile } = parseWin(notation);
  return scoreWin(hand, ctxFor(winningTile, overrides), rules);
}

/** Score, failing loudly when the fixture is not a win — the common case in yaku tests. */
export function scoreOk(
  notation: string,
  overrides: Partial<WinContext> = {},
  rules: RuleConfig = STANDARD_RULES,
): ScoreResult {
  const result = score(notation, overrides, rules);
  if (result === null) throw new Error(`Fixture is not a winning hand: ${notation}`);
  return result;
}

/** Yaku ids of a scored hand, for compact assertions. */
export function yakuIds(result: ScoreResult): string[] {
  return result.yaku.map((y) => y.name);
}

/** `"riichi 1, pinfu 1"` — readable failure output for a yaku list. */
export function yakuText(result: ScoreResult): string {
  const parts = result.yaku.map((y) => `${y.name} ${String(y.han)}`);
  if (result.yakuman.length > 0) parts.unshift(`yakuman: ${result.yakuman.join('+')}`);
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// Driving the state machine
// ---------------------------------------------------------------------------

/**
 * A scripted decision. Return `null` to fall through to the default policy — draw when it is time
 * to draw, tsumogiri when it is time to discard, pass on every call.
 */
export type Chooser = (
  state: GameState,
  seat: Seat,
  legal: readonly EngineAction[],
) => EngineAction | null;

/** A dealt game, ready at `awaiting-draw`. */
export function newGame(seed: string, config: RuleConfig = STANDARD_RULES): GameState {
  const state = createGameState(seed, config);
  startHand(state);
  return state;
}

export interface StackedDeal {
  /** Starting hands by **offset from the dealer** — `hands[0]` is the dealer's. 13 tiles each. */
  hands?: (readonly TileId[] | undefined)[];
  /** Live draws, in order, starting with the dealer's first. */
  draws?: readonly TileId[];
  /** Replacement tiles, in kan order. */
  rinshan?: readonly TileId[];
  /** Dora indicators 1…5. */
  dora?: readonly TileId[];
  /** Ura indicators, paired with `dora`. */
  ura?: readonly TileId[];
}

/**
 * Build a wall that deals exactly the hand you want.
 *
 * Rules tests need specific situations — a chankan, a triple ron, a nagashi pond — and searching
 * random seeds for them is both slow and fragile. This places the requested tiles at the indices
 * the deal and the dead wall read from, then fills every remaining slot with whatever is left.
 */
export function stackedWall(deal: StackedDeal): TileId[] {
  const tiles = new Array<TileId | null>(136).fill(null);
  const used = new Set<TileId>();

  const put = (index: number, tile: TileId): void => {
    if (used.has(tile)) throw new Error(`Tile ${String(tile)} placed twice`);
    used.add(tile);
    tiles[index] = tile;
  };

  // The 4-4-4-1 deal order, mirrored from `dealHands`.
  deal.hands?.forEach((hand, offset) => {
    if (hand === undefined) return;
    if (hand.length !== 13)
      throw new Error(`A starting hand is 13 tiles, got ${String(hand.length)}`);
    for (let round = 0; round < 3; round++) {
      for (let n = 0; n < 4; n++) put(round * 16 + offset * 4 + n, hand[round * 4 + n]!);
    }
    put(48 + offset, hand[12]!);
  });

  deal.draws?.forEach((tile, index) => put(52 + index, tile));
  deal.rinshan?.forEach((tile, index) => put(122 + index, tile));
  deal.dora?.forEach((tile, index) => put(126 + index * 2, tile));
  deal.ura?.forEach((tile, index) => put(127 + index * 2, tile));

  const spare: TileId[] = [];
  for (let tile = 0; tile < 136; tile++) if (!used.has(tile)) spare.push(tile);
  for (let index = 0; index < 136; index++)
    if (tiles[index] === null) tiles[index] = spare.shift()!;

  return tiles as TileId[];
}

/** {@link StackedDeal} written in fixture notation. Every group is allocated from one pool. */
export interface NotatedDeal {
  /** By offset from the dealer; `undefined` leaves that seat to the filler. */
  hands?: (string | undefined)[];
  draws?: string;
  rinshan?: string;
  dora?: string;
  ura?: string;
}

/**
 * A stacked game written in notation: `{ hands: ['234m567m234p567p2s'], draws: '9s' }`.
 *
 * Every group shares one allocator, so two hands can never be handed the same physical tile and a
 * fixture that asks for a fifth copy fails at setup rather than producing a subtly impossible wall.
 */
export function stackedGameFrom(deal: NotatedDeal, config: RuleConfig = STANDARD_RULES): GameState {
  const specs = [...(deal.hands ?? []), deal.draws, deal.rinshan, deal.dora, deal.ura];
  const present = specs.filter((spec): spec is string => spec !== undefined);
  const parsed = parseTileGroups(present);
  let cursor = 0;
  const next = (spec: string | undefined): TileId[] | undefined =>
    spec === undefined ? undefined : parsed[cursor++];

  const hands = (deal.hands ?? []).map(next);
  return stackedGame(
    {
      hands,
      draws: next(deal.draws),
      rinshan: next(deal.rinshan),
      dora: next(deal.dora),
      ura: next(deal.ura),
    },
    config,
  );
}

/** Answer every open call window with a pass, until nothing is pending. */
export function passAll(state: GameState): void {
  while (state.phase === 'awaiting-calls' || state.phase === 'awaiting-chankan') {
    const seats = pendingSeats(state);
    if (seats.length === 0) break;
    for (const seat of seats) {
      if (legalActions(state, seat).length > 0) applyAction(state, seat, { type: 'pass' });
    }
  }
}

/** Draw, discard (tsumogiri unless `choose` says otherwise) and clear the call window. */
export function playTurn(state: GameState, choose?: Chooser): void {
  const seat = state.turn;
  if (state.phase === 'awaiting-draw') {
    applyAction(state, seat, { type: 'draw' });
  }
  if (state.phase !== 'awaiting-discard') return;
  const legal = legalActions(state, state.turn);
  const action = choose?.(state, state.turn, legal) ?? { type: 'auto-discard' as const };
  applyAction(state, state.turn, action);
  passAll(state);
}

/** A game dealt from a stacked wall rather than a seed. */
export function stackedGame(deal: StackedDeal, config: RuleConfig = STANDARD_RULES): GameState {
  const state = createGameState('stacked', config);
  startHand(state);
  // `startHand` deals from the seeded wall; swap in the stack and re-deal from it.
  state.wall = wallFromTiles(stackedWall(deal));
  const dealt = dealToSeats(state.wall, state.dealerSeat);
  for (const seat of SEATS) {
    state.hands[seat].concealed = dealt[seat].slice().sort((a, b) => a - b);
  }
  return state;
}

/** Tiles from fixture notation, for building stacked hands readably. */
export function tiles(notation: string): TileId[] {
  return parseTiles(notation);
}

/**
 * Several tile groups allocated from one pool.
 *
 * Use this whenever a fixture describes more than one hand: separate `tiles()` calls both start
 * from copy 0, so two hands asking for `5p` would be handed the same physical tile.
 */
export function groups(...notations: string[]): TileId[][] {
  return parseTileGroups(notations);
}

function defaultChoice(legal: readonly EngineAction[]): EngineAction | undefined {
  const auto = legal.find((action) => action.type === 'auto-discard');
  if (auto !== undefined) return auto;
  const draw = legal.find((action) => action.type === 'draw');
  if (draw !== undefined) return draw;
  return legal.find((action) => action.type === 'pass');
}

/** The seats that owe a decision right now, in seat order. */
export function pendingSeats(state: GameState): Seat[] {
  return SEATS.filter((seat) => legalActions(state, seat).length > 0);
}

/**
 * Drive the state machine until the hand ends.
 *
 * `maxSteps` is a runaway guard: a hand is at most ~70 draws plus calls, so anything past a few
 * hundred actions means the machine is looping and the test should fail loudly rather than hang.
 */
export function runHand(state: GameState, choose?: Chooser, maxSteps = 800): GameEvent[] {
  const events: GameEvent[] = [];
  for (let step = 0; step < maxSteps; step++) {
    if (handIsOver(state)) return events;
    const seats = pendingSeats(state);
    if (seats.length === 0) throw new Error(`Nobody can act in phase ${state.phase}`);

    let acted = false;
    for (const seat of seats) {
      const legal = legalActions(state, seat);
      if (legal.length === 0) continue;
      const action = choose?.(state, seat, legal) ?? defaultChoice(legal);
      if (action === undefined) throw new Error(`No default action for seat ${String(seat)}`);
      events.push(...applyAction(state, seat, action));
      acted = true;
      if (handIsOver(state)) return events;
    }
    if (!acted) throw new Error(`Stalled in phase ${state.phase}`);
  }
  throw new Error(`Hand did not finish within ${String(maxSteps)} steps`);
}

/** A function rather than an inline comparison, so narrowing does not survive `applyAction`. */
export function handIsOver(state: GameState): boolean {
  return state.phase === 'hand-end' || state.phase === 'game-end';
}

/** Run hands until the game ends. */
export function runGame(state: GameState, choose?: Chooser, maxHands = 40): GameEvent[] {
  const events: GameEvent[] = [];
  for (let hand = 0; hand < maxHands; hand++) {
    events.push(...runHand(state, choose));
    if (state.gameOver) return events;
    events.push(...startHand(state));
  }
  throw new Error(`Game did not finish within ${String(maxHands)} hands`);
}

/** The first action of `type` in a legal-action list, or `undefined`. */
export function find<T extends EngineAction['type']>(
  legal: readonly EngineAction[],
  type: T,
): Extract<EngineAction, { type: T }> | undefined {
  return legal.find((action): action is Extract<EngineAction, { type: T }> => action.type === type);
}
