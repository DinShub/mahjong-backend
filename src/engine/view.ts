/**
 * The seat's-eye view, and the way back from the wire.
 *
 * Spec: `docs/03-domain-model.md` §6; `docs/05-realtime-protocol.md` §§5, 7; `docs/10-bots.md` §2.
 *
 * `project.ts` redacts one *event*. This redacts one *state*: `buildPlayerView()` is what
 * `game:snapshot`, a resync and a bot decision all read. The two are deliberately separate — an
 * event log is what a client folds, a view is what it starts from — but they answer to the same
 * rule: **a viewer's projection contains no concealed tile belonging to anyone else.**
 *
 * The other half of this file converts between the engine's physical `TileId` actions and the
 * wire's `TileStr` ones. That conversion cannot live in `contracts/` because resolving `"5m"` to a
 * copy needs the player's hand, and it must not live in the gateway because it is a rules question
 * about which physical tiles a hand holds. It lives here, next to the redaction it travels with.
 */

import { SEATS } from '@contracts/actions.js';
import {
  COPIES_PER_KIND,
  kindOf,
  kindToStr,
  tileIdToStr,
  tileStrToKind,
} from '@contracts/tiles.js';
import type {
  Action,
  ActionType,
  BotLevel,
  DiscardWire,
  PlayerInfo,
  Seat,
} from '@contracts/actions.js';
import type { TileKind, TileStr } from '@contracts/tiles.js';
import type { Viewer } from '@contracts/project.js';
import type {
  ConnectionState,
  PlayerView,
  PlayerViewSeat,
  Prompt,
  WaitView,
} from '@contracts/views.js';

import { isFuriten, legalActions, tenpaiWaits } from './legal.js';
import { meldToWire } from './meld.js';
import { emptyCounts } from './parse/counts.js';
import type { TileCounts } from './parse/counts.js';
import { handOf, wallRemaining } from './state.js';
import type { Discard, EngineAction, GameState, PlayerHand } from './state.js';
import { doraIndicators } from './wall.js';

/**
 * What a `PlayerView` needs that the engine does not know.
 *
 * The engine has no table, no sockets and no clock, so identity, connection state and the turn
 * clock are supplied by the caller. Everything else in a view is derived from `GameState`, which
 * is what keeps the redaction rule checkable in one place.
 */
export interface ViewMeta {
  tableId: string;
  /** Sequence number of the last event applied to this state. */
  seq: number;
  /** Index === seat. */
  players: readonly PlayerInfo[];
  /** Index === seat; defaults to `online`. */
  connections?: readonly ConnectionState[];
  /** Index === seat, remaining reserve seconds; defaults to 0. */
  clockBanks?: readonly number[];
  /** The prompt outstanding for *this* viewer, if any. */
  prompt?: Prompt | null;
}

const DEFAULT_CONNECTION: ConnectionState = 'online';

/** A `PlayerInfo` for a bot-filled seat. Bots are always labelled — `docs/10-bots.md` §5. */
export function botPlayerInfo(displayName: string, level: BotLevel, avatarId = 'bot'): PlayerInfo {
  return { userId: null, displayName, avatarId, isBot: true, botLevel: level };
}

function discardsToWire(hand: PlayerHand): DiscardWire[] {
  return hand.discards.map((discard) => ({
    tile: tileIdToStr(discard.tile),
    tsumogiri: discard.tsumogiri,
    riichiDeclaration: discard.riichiDeclaration,
    calledBy: discard.calledBy,
  }));
}

/**
 * Hands are face-up only after an exhaustive draw, and only for the seats that declared tenpai.
 * Every other ending either reveals nothing (an abortive draw) or is already over as far as the
 * view is concerned (an agari, whose hands travel in the event).
 */
function isTenpaiRevealed(state: GameState, seat: Seat): boolean {
  const outcome = state.outcome;
  if (outcome === null || outcome.kind !== 'ryuukyoku') return false;
  if (outcome.reason !== 'exhaustive') return false;
  return outcome.tenpai[seat] === true;
}

function seatView(state: GameState, seat: Seat, viewer: Viewer, meta: ViewMeta): PlayerViewSeat {
  const hand = state.hands[seat];
  const mine = seat === viewer;
  const revealed = isTenpaiRevealed(state, seat);
  // The drawn tile is listed separately so the client can render a tsumogiri; `handSize` counts it,
  // so `hand.length + (drawn ? 1 : 0) === handSize` for the viewer and opponents stay comparable.
  const concealed = mine || revealed ? hand.concealed.filter((tile) => tile !== hand.drawn) : null;

  return {
    seat,
    player: meta.players[seat] ?? botPlayerInfo(`Seat ${String(seat)}`, 'normal'),
    handSize: hand.concealed.length,
    hand: concealed === null ? null : concealed.map(tileIdToStr),
    drawn: mine && hand.drawn !== null ? tileIdToStr(hand.drawn) : null,
    melds: hand.melds.map(meldToWire),
    discards: discardsToWire(hand),
    riichi:
      hand.riichi === null
        ? null
        : { declaredOnTurn: hand.riichi.declaredOnTurn, ippatsu: hand.riichi.ippatsuLive },
    isTenpaiRevealed: revealed,
    connection: meta.connections?.[seat] ?? DEFAULT_CONNECTION,
    clockBank: meta.clockBanks?.[seat] ?? 0,
  };
}

/**
 * Everything `seat` is allowed to know about the game right now.
 *
 * Note what cannot be reached from here: the wall order, the seed, ura indicators, and any other
 * seat's concealed tiles. That is not a convention — a `PlayerView` has nowhere to put them, which
 * is why `docs/10-bots.md` §2 can promise that a bot sees exactly what a human sees by handing the
 * policy this object and nothing else.
 */
export function buildPlayerView(state: GameState, viewer: Viewer, meta: ViewMeta): PlayerView {
  return {
    seq: meta.seq,
    tableId: meta.tableId,
    config: state.config,
    round: state.round,
    kyoku: state.kyoku,
    honba: state.honba,
    riichiSticks: state.riichiSticks,
    dealer: state.dealerSeat,
    mySeat: viewer,
    scores: [...state.scores],
    wallRemaining: wallRemaining(state),
    doraIndicators: doraIndicators(state.wall).map(tileIdToStr),
    players: SEATS.map((seat) => seatView(state, seat, viewer, meta)),
    phase: state.phase,
    turn: state.turn,
    pendingPrompt: meta.prompt ?? null,
    lastEventSeq: meta.seq,
    myWaits: viewer === null ? null : seatWaits(state, viewer),
  };
}

/**
 * The viewer's own waits, and whether ron is blocked on them.
 *
 * `inMyDiscards` is recomputed here from the wait actually being reported rather than read off the
 * hand's furiten flag, so the two always describe the same set of tiles. `furiten` *is* the hand's
 * flag, because that is what governs ron — a seat can be furiten with an empty `inMyDiscards`
 * (temporary furiten after passing on a win, or riichi furiten), and a UI that inferred the state
 * from the discarded tiles alone would tell that player they may ron when they may not.
 */
export function seatWaits(state: GameState, viewer: Seat): WaitView {
  const hand = handOf(state, viewer);
  const kinds = tenpaiWaits(hand);
  const discarded = new Set(hand.discards.map((discard: Discard) => kindOf(discard.tile)));
  return {
    tiles: kinds.map(kindToStr),
    inMyDiscards: kinds.filter((kind) => discarded.has(kind)).map(kindToStr),
    furiten: isFuriten(hand),
  };
}

// ---------------------------------------------------------------------------
// Actions: engine ↔ wire
// ---------------------------------------------------------------------------

/** Actions the table generates for itself; never rendered and never sent by a client. */
const SERVER_ONLY: readonly ActionType[] = ['draw', 'auto-discard'];

/** The wire form of one engine action. Lossless except for *which copy* a discard names. */
export function toWireAction(action: EngineAction): Action {
  switch (action.type) {
    case 'discard':
      return {
        type: 'discard',
        tile: tileIdToStr(action.tile),
        ...(action.riichi === true ? { riichi: true } : {}),
      };
    case 'chi':
    case 'pon':
      return {
        type: action.type,
        tiles: [tileIdToStr(action.tiles[0]), tileIdToStr(action.tiles[1])],
      };
    case 'shouminkan':
      return { type: 'shouminkan', tile: tileIdToStr(action.tile) };
    case 'ankan':
      return { type: 'ankan', kind: action.kind };
    case 'draw':
    case 'daiminkan':
    case 'tsumo':
    case 'ron':
    case 'kyuushu':
    case 'pass':
    case 'auto-discard':
      return { type: action.type };
  }
}

/** A comparable identity for a wire action — two actions with the same key are the same button. */
export function wireActionKey(action: Action): string {
  switch (action.type) {
    case 'discard':
      return `discard:${action.tile}:${action.riichi === true ? 'r' : ''}`;
    case 'chi':
    case 'pon':
      return `${action.type}:${[...action.tiles].sort().join(',')}`;
    case 'shouminkan':
      return `shouminkan:${action.tile}`;
    case 'ankan':
      return `ankan:${String(action.kind)}`;
    default:
      return action.type;
  }
}

/**
 * `Prompt.options` for a legal-action list: wire form, server-only actions dropped, deduplicated,
 * order preserved.
 *
 * The dedup matters. The engine offers the tile you just drew and an identical one from your hand
 * as two separate discards, because a tsumogiri and a tedashi read differently at the table — but
 * they carry the same `TileStr`, so the client would render two buttons that look alike and do
 * (almost) the same thing. One button, and {@link resolveEngineAction} decides which copy it means.
 */
export function promptOptions(legal: readonly EngineAction[]): Action[] {
  const seen = new Set<string>();
  const out: Action[] = [];
  for (const action of legal) {
    if (SERVER_ONLY.includes(action.type)) continue;
    const wire = toWireAction(action);
    const key = wireActionKey(wire);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(wire);
  }
  return out;
}

/**
 * Resolve a wire action against what the seat may actually do, returning the engine action to
 * apply — or `null` when nothing legal matches, which is the gateway's `ILLEGAL_ACTION`.
 *
 * The only genuinely ambiguous case is a discard whose `TileStr` names both the drawn tile and a
 * copy already in hand. It resolves to the **drawn** copy, i.e. a tsumogiri, which is both the
 * Tenhou convention and the reading that matches what the client rendered: the drawn tile sits
 * detached, so "throw a tile identical to the one I just drew" is throwing the one I just drew.
 * The distinction is invisible in every respect except the tsumogiri flag opponents read.
 *
 * TODO(M3): if a client ever needs to tedashi a duplicate of its drawn tile, `DiscardAction` needs
 * a `fromDrawn` flag. Nothing in v1 does — the discard is the same physical face either way.
 */
export function resolveEngineAction(
  state: GameState,
  seat: Seat,
  action: Action,
  legal: readonly EngineAction[] = legalActions(state, seat),
): EngineAction | null {
  const key = wireActionKey(action);
  const matches = legal.filter((candidate) => wireActionKey(toWireAction(candidate)) === key);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!;

  const drawn = state.hands[seat].drawn;
  const tsumogiri = matches.find(
    (candidate) => candidate.type === 'discard' && candidate.tile === drawn,
  );
  return tsumogiri ?? matches[0]!;
}

// ---------------------------------------------------------------------------
// Read-back helpers
// ---------------------------------------------------------------------------

/**
 * Every tile the viewer can see, counted by kind — their own hand and melds, plus every pond,
 * every open meld and every revealed dora indicator on the table.
 *
 * This is the denominator for every "how many of these are left" question a policy asks: ukeire,
 * one-chance reasoning, and whether a wait is worth riichi. It is computed from the *view*, so a
 * policy cannot accidentally count a tile it was never shown.
 *
 * An ankan's four tiles are public — it is face down in appearance only, and the client renders it
 * — so they are counted. A called discard is counted once, in the meld that took it: the pond
 * keeps the tile as a record (see `assertInvariants`), so ponds skip called entries.
 */
export function visibleCounts(view: PlayerView): TileCounts {
  const counts = emptyCounts();
  const add = (tile: TileStr): void => {
    counts[tileStrToKind(tile)]!++;
  };

  for (const player of view.players) {
    for (const tile of player.hand ?? []) add(tile);
    if (player.drawn !== null) add(player.drawn);
    for (const meld of player.melds) for (const tile of meld.tiles) add(tile);
    for (const discard of player.discards) if (discard.calledBy === null) add(discard.tile);
  }
  for (const indicator of view.doraIndicators) add(indicator);
  return counts;
}

/** Copies of `kind` nobody has shown yet — `4 − visible`, the numerator of every ukeire count. */
export function unseenCopies(counts: TileCounts, kind: TileKind): number {
  return Math.max(0, COPIES_PER_KIND - counts[kind]!);
}
