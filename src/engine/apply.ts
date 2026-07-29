/**
 * `applyAction()` — the state machine.
 *
 * Spec: `docs/04-game-engine.md` §3; `docs/01-ruleset.md` §§2–9.
 *
 * Mutates `state` in place and returns the events the mutation produced. Mutation rather than
 * persistent structures because the engine runs inside a strictly serial `Table` actor and hand
 * analysis is already the hot path; the replayability the doc asks for comes from determinism
 * (same seed + same actions ⇒ same state) rather than from immutability, and is tested as such.
 *
 * Every action is re-validated against `legalActions()` before it is applied. There is no path
 * that trusts a caller.
 */

import { SEATS } from '@contracts/actions.js';
import { KIND_EAST, KIND_HAKU, KIND_NORTH, kindOf, tileIdToStr } from '@contracts/tiles.js';
import type {
  AgariResult,
  GameEvent,
  Placement,
  RyuukyokuReason,
  Seat,
} from '@contracts/actions.js';
import type { TileId, TileKind } from '@contracts/tiles.js';

import {
  eligibleResponders,
  evaluateWin,
  hasNagashi,
  isTenpaiHand,
  kuikaeKinds,
  legalActions,
  refreshFuriten,
  handWaits,
} from './legal.js';
import { meldToWire } from './meld.js';
import type { Meld } from './meld.js';
import { settleAgari } from './score/score.js';
import type { Liability, ScoreResult, WinnerEntry } from './score/score.js';
import { assertInvariants, dealHand, handOf, nextSeat, wallRemaining } from './state.js';
import type { AgariWinner, EngineAction, GameState, PlayerHand } from './state.js';
import { doraIndicators, drawRinshan, drawTile, revealDora, uraIndicators } from './wall.js';
import type { Wall } from './wall.js';

/** Points transferred at an exhaustive draw between tenpai and noten players. */
const NOTEN_POOL = 3000;
/** Nagashi mangan pays as a mangan tsumo. */
const NAGASHI_DEALER_EACH = 4000;
const NAGASHI_NON_DEALER_EACH = 2000;
const NAGASHI_NON_DEALER_FROM_DEALER = 4000;

export class IllegalActionError extends Error {}

const assertionsOn = process.env.NODE_ENV !== 'production';

function checkInvariants(state: GameState): void {
  if (assertionsOn) assertInvariants(state);
}

// ---------------------------------------------------------------------------
// Hand setup
// ---------------------------------------------------------------------------

/**
 * Deal the next hand and open it. Emits `hand-start`.
 *
 * `wall` is for the conformance replay only — see {@link dealHand}.
 */
export function startHand(state: GameState, wall?: Wall): GameEvent[] {
  dealHand(state, wall);
  state.phase = 'awaiting-draw';
  checkInvariants(state);
  return [
    {
      t: 'hand-start',
      handIndex: state.handIndex,
      round: state.round,
      kyoku: state.kyoku,
      honba: state.honba,
      riichiSticks: state.riichiSticks,
      dealer: state.dealerSeat,
      scores: [...state.scores],
      hands: SEATS.map((seat) => state.hands[seat].concealed.map(tileIdToStr)),
      doraIndicator: tileIdToStr(doraIndicators(state.wall)[0]!),
    },
  ];
}

// ---------------------------------------------------------------------------
// applyAction
// ---------------------------------------------------------------------------

function sameAction(a: EngineAction, b: EngineAction): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case 'discard':
      return (
        b.type === 'discard' && a.tile === b.tile && (a.riichi === true) === (b.riichi === true)
      );
    case 'chi':
    case 'pon':
      return (
        (b.type === 'chi' || b.type === 'pon') &&
        a.tiles[0] === b.tiles[0] &&
        a.tiles[1] === b.tiles[1]
      );
    case 'shouminkan':
      return b.type === 'shouminkan' && a.tile === b.tile;
    case 'ankan':
      return b.type === 'ankan' && a.kind === b.kind;
    default:
      return true;
  }
}

/**
 * Apply one action for one seat.
 *
 * Throws `IllegalActionError` when the action is not in `legalActions(state, seat)`. Callers are
 * expected to offer only legal actions; the throw is a bug detector, not a control-flow path.
 */
export function applyAction(state: GameState, seat: Seat, action: EngineAction): GameEvent[] {
  const legal = legalActions(state, seat);
  const resolved = resolveAutoAction(state, seat, action, legal);
  if (!legal.some((candidate) => sameAction(candidate, resolved))) {
    throw new IllegalActionError(
      `Seat ${String(seat)} cannot ${action.type} in phase ${state.phase}`,
    );
  }

  const events = dispatch(state, seat, resolved);
  checkInvariants(state);
  return events;
}

/** `auto-discard` is the timeout stand-in: tsumogiri, or the first legal discard. */
function resolveAutoAction(
  state: GameState,
  seat: Seat,
  action: EngineAction,
  legal: readonly EngineAction[],
): EngineAction {
  if (action.type !== 'auto-discard') return action;
  const hand = handOf(state, seat);
  const plain = legal.filter(
    (candidate): candidate is Extract<EngineAction, { type: 'discard' }> =>
      candidate.type === 'discard' && candidate.riichi !== true,
  );
  const tsumogiri = plain.find((candidate) => candidate.tile === hand.drawn);
  const chosen = tsumogiri ?? plain[0];
  if (chosen === undefined) {
    throw new IllegalActionError(`Seat ${String(seat)} has no legal discard`);
  }
  return chosen;
}

function dispatch(state: GameState, seat: Seat, action: EngineAction): GameEvent[] {
  switch (action.type) {
    case 'draw':
      return doDraw(state, seat);
    case 'discard':
      return doDiscard(state, seat, action.tile, action.riichi === true);
    case 'tsumo':
      return doTsumo(state, seat);
    case 'ankan':
      return doAnkan(state, seat, action.kind);
    case 'shouminkan':
      return doShouminkan(state, seat, action.tile);
    case 'kyuushu':
      return endHandByDraw(state, 'kyuushu_kyuuhai');
    case 'ron':
    case 'pass':
    case 'chi':
    case 'pon':
    case 'daiminkan':
      return recordResponse(state, seat, action);
    case 'auto-discard':
      throw new IllegalActionError('auto-discard should have been resolved');
  }
}

// ---------------------------------------------------------------------------
// Draw and discard
// ---------------------------------------------------------------------------

function doDraw(state: GameState, seat: Seat): GameEvent[] {
  const hand = handOf(state, seat);
  const tile = drawTile(state.wall);
  hand.concealed.push(tile);
  hand.concealed.sort((a, b) => a - b);
  hand.drawn = tile;
  hand.isTemporaryFuriten = false;
  state.lastDrawWasRinshan = false;
  state.turnCounter++;
  state.phase = 'awaiting-discard';

  return [
    {
      t: 'draw',
      seat,
      tile: tileIdToStr(tile),
      fromRinshan: false,
      wallRemaining: wallRemaining(state),
    },
  ];
}

function drawReplacement(state: GameState, seat: Seat): GameEvent[] {
  const hand = handOf(state, seat);
  const tile = drawRinshan(state.wall);
  hand.concealed.push(tile);
  hand.concealed.sort((a, b) => a - b);
  hand.drawn = tile;
  hand.isTemporaryFuriten = false;
  state.lastDrawWasRinshan = true;
  state.turnCounter++;
  state.phase = 'awaiting-discard';

  return [
    {
      t: 'draw',
      seat,
      tile: tileIdToStr(tile),
      fromRinshan: true,
      wallRemaining: wallRemaining(state),
    },
  ];
}

function doDiscard(
  state: GameState,
  seat: Seat,
  tile: TileId,
  declaringRiichi: boolean,
): GameEvent[] {
  const hand = handOf(state, seat);
  const tsumogiri = hand.drawn === tile;

  removeTile(hand, tile);
  hand.drawn = null;
  hand.forbiddenDiscards = [];
  hand.discards.push({
    tile,
    tsumogiri,
    riichiDeclaration: declaringRiichi,
    calledBy: null,
  });
  // Ippatsu survives exactly one go-around: it dies when its declarer discards again.
  if (hand.riichi !== null && !declaringRiichi) hand.riichi.ippatsuLive = false;

  // The go-around this seat let a winning tile pass in is now over, so temporary furiten lifts.
  // A draw clears it too, and normally gets there first — but a seat that *called* never draws,
  // and used to stay furiten for the rest of the hand. Their own discard is the boundary that
  // covers both paths, since a call is always followed by one.
  hand.isTemporaryFuriten = false;

  refreshFuriten(state, seat);

  const events: GameEvent[] = [
    { t: 'discard', seat, tile: tileIdToStr(tile), tsumogiri, riichi: declaringRiichi },
  ];

  // A minkan or shouminkan dora is flipped once the kan caller has discarded — before the call
  // window opens, so a ron on this very discard counts it.
  events.push(...flushKanDora(state));

  const eligible = openCallWindow(state, seat, tile, declaringRiichi);
  if (eligible.length > 0) return events;

  return [...events, ...closeCallWindow(state)];
}

/**
 * Flip every kan dora still owed.
 *
 * An open kan's indicator waits for its caller's next *action*, which is normally the discard that
 * follows the replacement draw — but a player may kan again off that replacement tile instead, and
 * then the first kan's indicator is flipped at the second declaration. Both are owed and both are
 * paid; treating the debt as a flag silently dropped one of them.
 */
function flushKanDora(state: GameState): GameEvent[] {
  const events: GameEvent[] = [];
  while (state.pendingKanDora > 0) {
    state.pendingKanDora--;
    events.push({ t: 'dora-revealed', indicator: tileIdToStr(revealDora(state.wall)) });
  }
  return events;
}

function removeTile(hand: PlayerHand, tile: TileId): void {
  const index = hand.concealed.indexOf(tile);
  if (index < 0) throw new IllegalActionError(`Tile ${String(tile)} is not in hand`);
  hand.concealed.splice(index, 1);
}

/**
 * Temporary furiten for everyone who let a winning tile go by.
 *
 * Applied when the window **closes**, not when the tile is discarded: a seat being offered ron on
 * a tile has not declined it yet, and marking them furiten first would make the ron they are
 * holding illegal. It applies to every seat whose wait the tile hits — including seats that were
 * never offered anything, since §7 covers "discarded during the same go-around by any player".
 */
function markTemporaryFuriten(state: GameState, discarder: Seat, tile: TileId): void {
  const kind = kindOf(tile);
  for (const seat of SEATS) {
    if (seat === discarder) continue;
    const hand = handOf(state, seat);
    if (!handWaits(hand).includes(kind)) continue;
    hand.isTemporaryFuriten = true;
    // Once furiten strikes a riichi hand it lasts until the hand ends.
    if (hand.riichi !== null) hand.isFuriten = true;
  }
}

// ---------------------------------------------------------------------------
// Decision windows
// ---------------------------------------------------------------------------

function openCallWindow(
  state: GameState,
  discarder: Seat,
  tile: TileId,
  isRiichiDeclaration: boolean,
): Seat[] {
  state.phase = 'awaiting-calls';
  state.pendingDiscard = {
    seat: discarder,
    tile,
    eligible: [],
    responses: [null, null, null, null],
    isRiichiDeclaration,
  };
  const eligible = eligibleResponders(state);
  state.pendingDiscard.eligible = eligible;
  if (eligible.length === 0) state.pendingDiscard.eligible = [];
  return eligible;
}

function recordResponse(state: GameState, seat: Seat, action: EngineAction): GameEvent[] {
  const pending = state.phase === 'awaiting-chankan' ? state.pendingKan : state.pendingDiscard;
  if (pending === null) throw new IllegalActionError('No decision window is open');
  pending.responses[seat] = action;

  if (!windowIsSettled(state, pending.eligible, pending.responses)) return [];
  return state.phase === 'awaiting-chankan' ? closeChankanWindow(state) : closeCallWindow(state);
}

/**
 * Can the window close?
 *
 * Yes once every eligible seat has answered — and also as soon as a `ron` is in and no other
 * ron-eligible seat is still outstanding, because nothing outranks ron. That is the early-close
 * optimisation of `docs/04-game-engine.md` §3: a pon candidate never has to wait out a deadline it
 * cannot win.
 */
function windowIsSettled(
  state: GameState,
  eligible: readonly Seat[],
  responses: readonly (EngineAction | null)[],
): boolean {
  const outstanding = eligible.filter((seat) => responses[seat] == null);
  if (outstanding.length === 0) return true;

  const anyRon = eligible.some((seat) => responses[seat]?.type === 'ron');
  if (!anyRon) return false;
  // Wait only for seats that could also declare ron — double ron has to be given its chance.
  return outstanding.every((seat) => !legalActions(state, seat).some((a) => a.type === 'ron'));
}

/** Treat every outstanding seat as a pass and resolve. The Table actor calls this on a timeout. */
export function closeWindowOnTimeout(state: GameState): GameEvent[] {
  const pending = state.phase === 'awaiting-chankan' ? state.pendingKan : state.pendingDiscard;
  if (pending === null) return [];
  for (const seat of pending.eligible) {
    if (pending.responses[seat] == null) pending.responses[seat] = { type: 'pass' };
  }
  const events =
    state.phase === 'awaiting-chankan' ? closeChankanWindow(state) : closeCallWindow(state);
  checkInvariants(state);
  return events;
}

function closeCallWindow(state: GameState): GameEvent[] {
  const pending = state.pendingDiscard;
  if (pending === null) return [];

  const rons = pending.eligible.filter((seat) => pending.responses[seat]?.type === 'ron');
  if (rons.length >= 3 && state.config.sanchahouAborts) {
    state.pendingDiscard = null;
    return endHandByDraw(state, 'sanchahou');
  }
  if (rons.length > 0) {
    const tile = pending.tile;
    const from = pending.seat;
    state.pendingDiscard = null;
    return resolveAgari(
      state,
      rons.map((seat) => ({ seat, from, tile, isTsumo: false, isChankan: false })),
    );
  }

  // Nobody won on it, so everyone whose wait it hit is now temporarily furiten.
  markTemporaryFuriten(state, pending.seat, pending.tile);

  // The riichi declaration (if any) survived and the stick is paid now, not at declaration.
  const events: GameEvent[] = [];
  if (pending.isRiichiDeclaration) events.push(...acceptRiichi(state, pending.seat));

  const caller = pending.eligible.find((seat) => {
    const response = pending.responses[seat];
    return response?.type === 'pon' || response?.type === 'daiminkan';
  });
  const chiCaller = pending.eligible.find((seat) => pending.responses[seat]?.type === 'chi');
  const winner = caller ?? chiCaller;

  if (winner !== undefined) {
    const response = pending.responses[winner]!;
    state.pendingDiscard = null;
    return [...events, ...applyCall(state, winner, pending.seat, pending.tile, response)];
  }

  state.pendingDiscard = null;

  // Suucha riichi: the fourth riichi declaration survived its discard.
  if (state.riichiDeclarations >= 4) {
    return [...events, ...endHandByDraw(state, 'suucha_riichi')];
  }
  if (isSuufonRenda(state)) {
    return [...events, ...endHandByDraw(state, 'suufon_renda')];
  }
  // Suukaikan: four kans across more than one player, settled by the following discard.
  if (state.kanCount >= 4 && !oneKannerOnly(state)) {
    return [...events, ...endHandByDraw(state, 'suukaikan')];
  }
  if (wallRemaining(state) === 0) {
    return [...events, ...endHandByDraw(state, 'exhaustive')];
  }

  state.turn = nextSeat(state.turn);
  state.phase = 'awaiting-draw';
  return events;
}

function oneKannerOnly(state: GameState): boolean {
  return SEATS.some((seat) => state.kansBySeat[seat] === state.kanCount);
}

/** All four first discards are the same wind, with no call in between. */
function isSuufonRenda(state: GameState): boolean {
  if (!state.firstGoAroundIntact) return false;
  const firsts: TileKind[] = [];
  for (const seat of SEATS) {
    const hand = handOf(state, seat);
    if (hand.discards.length !== 1) return false;
    firsts.push(kindOf(hand.discards[0]!.tile));
  }
  const [first] = firsts;
  if (first === undefined || first < 27 || first > 30) return false;
  return firsts.every((kind) => kind === first);
}

function acceptRiichi(state: GameState, seat: Seat): GameEvent[] {
  const hand = handOf(state, seat);
  const isDouble = state.firstGoAroundIntact && hand.discards.length === 1;
  hand.riichi = { declaredOnTurn: state.turnCounter, isDouble, ippatsuLive: state.config.ippatsu };
  state.scores[seat] -= 1000;
  state.riichiSticks++;
  state.riichiDeclarations++;
  refreshFuriten(state, seat);
  return [{ t: 'riichi-accepted', seat, sticks: state.riichiSticks, scores: [...state.scores] }];
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/**
 * Any call kills every live ippatsu and ends the untouched first go-around.
 *
 * "Any" includes a kan declared out of the caller's own hand, and includes the caller's own riichi
 * — `docs/01-ruleset.md` §6. The engine used to exempt ankan and shouminkan, which quietly paid an
 * extra han on every riichi hand that kanned inside its ippatsu turn; the conformance corpus found
 * it. A *robbed* shouminkan is the one exception, and it is handled by calling this only once the
 * kan has survived its chankan window: a kan that was robbed never happened.
 */
function callInterrupts(state: GameState): void {
  state.firstGoAroundIntact = false;
  for (const seat of SEATS) {
    const hand = handOf(state, seat);
    if (hand.riichi !== null) hand.riichi.ippatsuLive = false;
  }
}

function applyCall(
  state: GameState,
  seat: Seat,
  from: Seat,
  tile: TileId,
  action: EngineAction,
): GameEvent[] {
  const hand = handOf(state, seat);
  const discarder = handOf(state, from);
  discarder.discards[discarder.discards.length - 1]!.calledBy = seat;

  callInterrupts(state);

  let meld: Meld;
  if (action.type === 'chi' || action.type === 'pon') {
    const [a, b] = action.tiles;
    removeTile(hand, a);
    removeTile(hand, b);
    const tiles = [tile, a, b].sort((x, y) => x - y);
    meld = {
      type: action.type,
      tiles,
      calledTile: tile,
      from,
      calledIndex: tiles.indexOf(tile),
    };
    hand.forbiddenDiscards = kuikaeKinds(tile, [a, b], action.type === 'chi');
  } else {
    const copies = hand.concealed.filter((t) => kindOf(t) === kindOf(tile)).slice(0, 3);
    for (const copy of copies) removeTile(hand, copy);
    const tiles = [tile, ...copies].sort((x, y) => x - y);
    meld = { type: 'daiminkan', tiles, calledTile: tile, from, calledIndex: tiles.indexOf(tile) };
  }

  hand.melds.push(meld);
  hand.isMenzen = false;
  hand.drawn = null;
  state.turn = seat;
  refreshFuriten(state, seat);

  const events: GameEvent[] = [{ t: 'call', seat, meld: meldToWire(meld), from }];

  if (meld.type === 'daiminkan') {
    state.kanCount++;
    state.kansBySeat[seat]++;
    if (state.kanCount > 4) return [...events, ...endHandByDraw(state, 'suukaikan')];
    // The kan dora waits for this player's discard; the replacement tile comes first.
    if (state.config.kanDora) state.pendingKanDora++;
    return [...events, ...drawReplacement(state, seat)];
  }

  state.phase = 'awaiting-discard';
  return events;
}

function doAnkan(state: GameState, seat: Seat, kind: TileKind): GameEvent[] {
  const hand = handOf(state, seat);
  const tiles = hand.concealed.filter((tile) => kindOf(tile) === kind);
  for (const tile of tiles) removeTile(hand, tile);
  const meld: Meld = {
    type: 'ankan',
    tiles: tiles.slice().sort((a, b) => a - b),
    calledTile: null,
    from: null,
    calledIndex: null,
  };
  hand.melds.push(meld);
  hand.drawn = null;
  state.kanCount++;
  state.kansBySeat[seat]++;
  // An ankan is not robbable under this ruleset, so it stands the moment it is declared.
  callInterrupts(state);
  refreshFuriten(state, seat);

  const events: GameEvent[] = [{ t: 'call', seat, meld: meldToWire(meld), from: seat }];
  if (state.kanCount > 4) return [...events, ...endHandByDraw(state, 'suukaikan')];

  // Declaring settles anything an earlier open kan still owed, then this ankan flips its own
  // dora immediately, before the replacement draw.
  events.push(...flushKanDora(state));
  if (state.config.kanDora) {
    const indicator = revealDora(state.wall);
    events.push({ t: 'dora-revealed', indicator: tileIdToStr(indicator) });
  }
  return [...events, ...drawReplacement(state, seat)];
}

function doShouminkan(state: GameState, seat: Seat, tile: TileId): GameEvent[] {
  const hand = handOf(state, seat);
  const kind = kindOf(tile);
  const meldIndex = hand.melds.findIndex(
    (meld) => meld.type === 'pon' && kindOf(meld.tiles[0]!) === kind,
  );
  if (meldIndex < 0) throw new IllegalActionError('No pon to add to');

  removeTile(hand, tile);
  const pon = hand.melds[meldIndex]!;
  // The original call is preserved: sekinin barai and the sideways-stacked rendering both need it.
  hand.melds[meldIndex] = {
    ...pon,
    type: 'shouminkan',
    tiles: [...pon.tiles, tile],
  };
  hand.drawn = null;
  state.kanCount++;
  state.kansBySeat[seat]++;

  const events: GameEvent[] = [
    { t: 'call', seat, meld: meldToWire(hand.melds[meldIndex]), from: pon.from ?? seat },
  ];
  if (state.kanCount > 4) return [...events, ...endHandByDraw(state, 'suukaikan')];

  // Declaring settles what an earlier open kan owed — this one's own indicator waits for the
  // chankan window, since a robbed kan flips nothing.
  events.push(...flushKanDora(state));

  // A shouminkan is robbable. Open a chankan window before anything else happens.
  state.phase = 'awaiting-chankan';
  state.pendingKan = {
    seat,
    tile,
    meldIndex,
    eligible: [],
    responses: [null, null, null, null],
  };
  const eligible = eligibleResponders(state);
  state.pendingKan.eligible = eligible;
  if (eligible.length > 0) return events;
  return [...events, ...closeChankanWindow(state)];
}

function closeChankanWindow(state: GameState): GameEvent[] {
  const pending = state.pendingKan;
  if (pending === null) return [];

  const rons = pending.eligible.filter((seat) => pending.responses[seat]?.type === 'ron');
  const { seat, tile } = pending;
  state.pendingKan = null;

  if (rons.length >= 3 && state.config.sanchahouAborts) return endHandByDraw(state, 'sanchahou');
  if (rons.length > 0) {
    return resolveAgari(
      state,
      rons.map((winner) => ({ seat: winner, from: seat, tile, isTsumo: false, isChankan: true })),
    );
  }

  // A robbable tile that nobody robbed leaves the same furiten trail an ordinary discard would.
  markTemporaryFuriten(state, seat, tile);
  // The kan stands only now that the window has closed without a robbery, so this is where it
  // interrupts — a robbed kan is undone and never cancelled anyone's ippatsu.
  callInterrupts(state);
  if (state.config.kanDora) state.pendingKanDora++;
  return drawReplacement(state, seat);
}

// ---------------------------------------------------------------------------
// Wins
// ---------------------------------------------------------------------------

function doTsumo(state: GameState, seat: Seat): GameEvent[] {
  const hand = handOf(state, seat);
  const tile = hand.drawn;
  if (tile === null) throw new IllegalActionError('Cannot tsumo without a drawn tile');
  return resolveAgari(state, [{ seat, from: seat, tile, isTsumo: true, isChankan: false }]);
}

interface WinClaim {
  seat: Seat;
  from: Seat;
  tile: TileId;
  isTsumo: boolean;
  isChankan: boolean;
}

/**
 * Who, if anyone, is liable for a hand under sekinin barai.
 *
 * The rule is about *calls*: liability attaches to the player whose discard handed over the third
 * dragon or the fourth wind. A hand that assembled them concealed carries none.
 *
 * There is deliberately **no** daiminkan-rinshan liability. Paper rulesets have one — the discarder
 * of a kanned tile pays the whole hand if the kan's replacement tile wins — and the engine used to
 * implement it, but the conformance corpus settles it: Tenhou splits those payments normally, and
 * `docs/01-ruleset.md` follows Tenhou wherever the two differ.
 */
function liabilityFor(state: GameState, hand: PlayerHand, result: ScoreResult): Liability | null {
  if (!state.config.sekininBarai) return null;

  const openTripletFrom = (predicate: (kind: TileKind) => boolean, need: number): Seat | null => {
    const melds = hand.melds.filter(
      (meld) => meld.type !== 'chi' && predicate(kindOf(meld.tiles[0]!)),
    );
    if (melds.length < need) return null;
    const last = melds[melds.length - 1]!;
    return last.type === 'ankan' || last.from == null ? null : last.from;
  };

  if (result.yakuman.includes('daisangen')) {
    const from = openTripletFrom((kind) => kind >= KIND_HAKU, 3);
    if (from !== null) return { seat: from, reason: 'daisangen' };
  }
  if (result.yakuman.includes('daisuushii')) {
    const from = openTripletFrom((kind) => kind >= KIND_EAST && kind <= KIND_NORTH, 4);
    if (from !== null) return { seat: from, reason: 'daisuushii' };
  }

  return null;
}

function resolveAgari(state: GameState, claims: readonly WinClaim[]): GameEvent[] {
  const winners: AgariWinner[] = [];
  const entries: WinnerEntry[] = [];

  for (const claim of claims) {
    const result = evaluateWin(state, claim.seat, claim.tile, claim.isTsumo, {
      isChankan: claim.isChankan,
    });
    if (result === null) throw new IllegalActionError(`Seat ${String(claim.seat)} cannot win`);
    const liability = liabilityFor(state, handOf(state, claim.seat), result);
    winners.push({
      seat: claim.seat,
      from: claim.from,
      result,
      liableSeat: liability?.seat ?? null,
    });
    entries.push({ seat: claim.seat, from: claim.from, result, liability });
  }

  const settlement = settleAgari({
    winners: entries,
    dealerSeat: state.dealerSeat,
    honba: state.honba,
    riichiSticks: state.riichiSticks,
  });

  for (const seat of SEATS) state.scores[seat] += settlement.scoreDeltas[seat];
  state.riichiSticks = 0;

  const anyRiichi = winners.some((winner) => handOf(state, winner.seat).riichi !== null);
  const results: AgariResult[] = winners.map((winner, index) => {
    const hand = handOf(state, winner.seat);
    // On a ron the winning tile is still in the discarder's pond, so add it to the revealed hand:
    // the client renders the 14 tiles that scored, not the 13 that were held.
    const concealed =
      winner.from === winner.seat
        ? [...hand.concealed]
        : [...hand.concealed, claims[index]!.tile].sort((a, b) => a - b);
    return {
      seat: winner.seat,
      from: winner.from,
      hand: concealed.map(tileIdToStr),
      melds: hand.melds.map(meldToWire),
      winningTile: tileIdToStr(claims[index]!.tile),
      yaku: winner.result.yaku,
      yakuman: winner.result.yakuman,
      dora: winner.result.dora,
      uraDora: winner.result.uraDora,
      redDora: winner.result.redDora,
      han: winner.result.han,
      fu: winner.result.fu,
      points: settlement.winnerTotals[index]!,
      scoreDeltas: [...settlement.scoreDeltas],
      limitName: winner.result.limitName,
    };
  });

  state.outcome = { kind: 'agari', winners, scoreDeltas: [...settlement.scoreDeltas] };
  state.phase = 'hand-end';

  const event: GameEvent = {
    t: 'agari',
    winners: results,
    scores: [...state.scores],
    scoreDeltas: [...settlement.scoreDeltas],
    ...(anyRiichi && state.config.uraDora
      ? { uraIndicators: uraIndicators(state.wall).map(tileIdToStr) }
      : {}),
  };
  return [event, ...finishHand(state)];
}

// ---------------------------------------------------------------------------
// Draws
// ---------------------------------------------------------------------------

function endHandByDraw(state: GameState, reason: RyuukyokuReason): GameEvent[] {
  state.pendingDiscard = null;
  state.pendingKan = null;

  const deltas: [number, number, number, number] = [0, 0, 0, 0];
  const tenpai = SEATS.map((seat) => isTenpaiHand(handOf(state, seat)));
  let nagashi: Seat[] = [];

  if (reason === 'exhaustive') {
    nagashi = state.config.nagashiMangan
      ? SEATS.filter((seat) => hasNagashi(handOf(state, seat)))
      : [];

    if (nagashi.length > 0) {
      // Nagashi pays as a mangan tsumo and replaces the tenpai payments entirely.
      for (const winner of nagashi) {
        const winnerIsDealer = winner === state.dealerSeat;
        for (const payer of SEATS) {
          if (payer === winner) continue;
          const amount = winnerIsDealer
            ? NAGASHI_DEALER_EACH
            : payer === state.dealerSeat
              ? NAGASHI_NON_DEALER_FROM_DEALER
              : NAGASHI_NON_DEALER_EACH;
          deltas[payer] -= amount;
          deltas[winner] += amount;
        }
      }
    } else {
      const tenpaiSeats = SEATS.filter((seat) => tenpai[seat]);
      const notenSeats = SEATS.filter((seat) => !tenpai[seat]);
      if (tenpaiSeats.length > 0 && notenSeats.length > 0) {
        const perTenpai = NOTEN_POOL / tenpaiSeats.length;
        const perNoten = NOTEN_POOL / notenSeats.length;
        for (const seat of tenpaiSeats) deltas[seat] += perTenpai;
        for (const seat of notenSeats) deltas[seat] -= perNoten;
      }
    }
  }

  for (const seat of SEATS) state.scores[seat] += deltas[seat];

  state.outcome = {
    kind: 'ryuukyoku',
    reason,
    tenpai,
    nagashi,
    scoreDeltas: [...deltas],
  };
  state.phase = 'hand-end';

  const event: GameEvent = {
    t: 'ryuukyoku',
    reason,
    tenpai,
    hands: SEATS.map((seat) =>
      reason === 'exhaustive' && tenpai[seat]
        ? handOf(state, seat).concealed.map(tileIdToStr)
        : null,
    ),
    scores: [...state.scores],
    scoreDeltas: [...deltas],
    ...(nagashi.length > 0 ? { nagashi } : {}),
  };
  return [event, ...finishHand(state)];
}

// ---------------------------------------------------------------------------
// Hand and game end
// ---------------------------------------------------------------------------

/** Dealer rotation, honba, and whether the game is over. Emits `hand-end` then maybe `game-end`. */
function finishHand(state: GameState): GameEvent[] {
  const outcome = state.outcome;
  if (outcome === null) return [];

  const dealerKeeps = dealerRepeats(state, outcome);
  const abortive = outcome.kind === 'ryuukyoku' && outcome.reason !== 'exhaustive';

  // Honba counts hands that did not settle, so a *draw* always adds one — including an exhaustive
  // draw the dealer was noten for, where the deal rotates and the counter still goes up
  // (`docs/01-ruleset.md` §7). Only a non-dealer win clears it.
  if (dealerKeeps || outcome.kind === 'ryuukyoku') state.honba++;
  else state.honba = 0;

  const events: GameEvent[] = [];
  const nextDealer = dealerKeeps || abortive ? state.dealerSeat : nextSeat(state.dealerSeat);

  events.push({
    t: 'hand-end',
    nextDealer,
    nextHonba: state.honba,
    riichiSticks: state.riichiSticks,
  });

  if (gameShouldEnd(state, { dealerKeeps, abortive })) {
    state.phase = 'game-end';
    state.gameOver = true;
    events.push({ t: 'game-end', placements: finalPlacements(state), seed: state.seed });
    return events;
  }

  if (!(dealerKeeps || abortive)) {
    state.dealerSeat = nextDealer;
    state.kyoku++;
    if (state.kyoku > 4) {
      state.kyoku = 1;
      state.round = ((state.round + 1) % 4) as GameState['round'];
    }
  }
  state.handIndex++;
  return events;
}

function dealerRepeats(state: GameState, outcome: NonNullable<GameState['outcome']>): boolean {
  if (outcome.kind === 'agari') {
    return outcome.winners.some((winner) => winner.seat === state.dealerSeat);
  }
  if (outcome.reason !== 'exhaustive') return true;
  return outcome.tenpai[state.dealerSeat] === true;
}

/** How many hands the configured length runs before extension rounds are considered. */
function lastKyokuOfLength(state: GameState): { round: number; kyoku: number } {
  return state.config.length === 'tonpuusen' ? { round: 0, kyoku: 4 } : { round: 1, kyoku: 4 };
}

function gameShouldEnd(
  state: GameState,
  outcome: { dealerKeeps: boolean; abortive: boolean },
): boolean {
  // Tobi ends the game the moment anyone goes below zero, wherever the hand fell.
  if (state.config.tobi && state.scores.some((score) => score < 0)) return true;

  const last = lastKyokuOfLength(state);
  const past =
    state.round > last.round || (state.round === last.round && state.kyoku >= last.kyoku);
  if (!past) return false;

  // An abortive draw voids the hand; it is replayed with another honba, whatever the round.
  if (outcome.abortive) return false;

  // Enchousen: nobody has reached the return points, so play sudden death into the next round.
  if (state.config.enchousen && Math.max(...state.scores) < state.config.returnPoints) {
    const hardCap = state.config.length === 'tonpuusen' ? 1 : 2;
    return state.round >= hardCap && state.kyoku >= 4;
  }

  // The deal rotating past the final hand ends the game.
  if (!outcome.dealerKeeps) return true;

  // Agari-yame / tenpai-yame: the final dealer may stop, but only from first place. Default is to
  // take it automatically rather than prompt — `docs/01-ruleset.md` §3, open decision 1.
  if (!state.config.agariYame) return false;
  const dealerScore = state.scores[state.dealerSeat];
  return SEATS.every(
    (seat) =>
      seat === state.dealerSeat ||
      dealerScore > state.scores[seat] ||
      (dealerScore === state.scores[seat] && state.dealerSeat < seat),
  );
}

/**
 * Placements with oka and uma applied.
 *
 * Ties in raw score break by seat order from the starting dealer, so there are never two seconds.
 * Leftover riichi sticks go to first place.
 *
 * The oka is the gap between the 25 000 everyone starts with and the 30 000 they are scored
 * against: four times 5 000, awarded to first place. Subtracting the return points is only half of
 * it — without the matching award the four net scores sum to −20 instead of 0, and a rating
 * pipeline fed those numbers would leak a fifth of a game's stake per game
 * (`docs/01-ruleset.md` §4).
 */
export function finalPlacements(state: GameState): Placement[] {
  const scores = [...state.scores];
  const leftover = state.riichiSticks * 1000;

  const order = [...SEATS].sort((a, b) => scores[b]! - scores[a]! || a - b);
  const winner = order[0]!;
  scores[winner]! += leftover;

  const oka = (4 * (state.config.returnPoints - state.config.startingPoints)) / 1000;

  return order.map((seat, index) => {
    const raw = scores[seat]!;
    const uma = state.config.uma[index] ?? 0;
    const net = (raw - state.config.returnPoints) / 1000 + uma + (index === 0 ? oka : 0);
    return {
      seat,
      place: (index + 1) as 1 | 2 | 3 | 4,
      finalScore: raw,
      netScore: Math.round(net * 10) / 10,
    };
  });
}
