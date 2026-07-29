/**
 * Replay imported Tenhou logs through the engine and diff the results. Dev-only.
 *
 * Spec: `docs/04-game-engine.md` §5 ("Conformance").
 *
 * This is the test the engine is actually graded on. Everything else in `src/engine/` is checked
 * against what the ruleset doc *says*; this is checked against what a million real games *did*.
 *
 * How a hand is replayed:
 *
 * 1. **Rebuild the wall.** A Tenhou log fixes every physical tile: who was dealt what, the draw
 *    order, the rinshan tiles, the dora and ura indicators. Laid back out in the engine's wall
 *    layout, the engine deals the same hands and draws the same tiles — so the two engines are
 *    fed identical information and any difference in outcome is a difference in *rules*.
 * 2. **Drive `applyAction`.** Every draw, discard, call, riichi and win in the log is applied as
 *    an engine action. `applyAction` re-validates against `legalActions()`, so a call Tenhou
 *    allowed and the engine forbids surfaces here as a thrown `IllegalActionError` — that is a
 *    legality divergence and it is reported as loudly as a scoring one.
 * 3. **Diff the outcome.** Yaku list, han, fu, points and the per-seat score deltas.
 *
 * Between hands the engine's own bookkeeping is checked against the next hand's `<INIT>`: dealer
 * rotation, honba, riichi sticks and running scores. At the end, `finalPlacements()` is compared
 * to Tenhou's `owari`. So the replay covers the whole game, not just the scoring.
 *
 * Each hand is otherwise replayed from a clean state. One divergence then costs one hand instead
 * of poisoning every hand after it, which matters when the report is a list of distinct bugs.
 */

import { SEATS } from '../../src/contracts/actions.js';
import {
  TILE_COUNT,
  isRedTileId,
  kindOf,
  kindToStr,
  tileIdToStr,
} from '../../src/contracts/tiles.js';
import type { RuleConfig, Seat, Wind, YakuId } from '../../src/contracts/actions.js';
import type { TileId } from '../../src/contracts/tiles.js';
import { STANDARD_RULES } from '../../src/contracts/actions.js';

import {
  applyAction,
  closeWindowOnTimeout,
  finalPlacements,
  startHand,
} from '../../src/engine/apply.js';
import { legalActions } from '../../src/engine/legal.js';
import { createGameState, handOf, wallRemaining } from '../../src/engine/state.js';
import type { EngineAction, GameState } from '../../src/engine/state.js';
import {
  DEALT_TILES,
  DEAD_WALL_START,
  doraIndicators,
  uraIndicators,
  wallFromTiles,
} from '../../src/engine/wall.js';

import { ankanKind } from './mjlog.js';
import type { MjlogAgari, MjlogCall, MjlogGame, MjlogHand, MjlogRyuukyoku } from './mjlog.js';
import {
  engineYaku,
  isDoraId,
  yakuLabel,
  TENHOU_DORA,
  TENHOU_RED_DORA,
  TENHOU_URA_DORA,
} from './yaku-table.js';

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export type DivergenceKind =
  /** The engine refused an action Tenhou performed, or demanded one it did not. */
  | 'legality'
  /** Agari where Tenhou had a draw, or a different draw reason. */
  | 'outcome'
  | 'yaku'
  | 'han'
  | 'fu'
  | 'points'
  /** Per-seat score change, including honba, riichi sticks and sekinin barai. */
  | 'settlement'
  /** Dealer rotation, honba or stick carryover between hands. */
  | 'progression'
  /** Which dora indicators were face up, and when. */
  | 'dora'
  /** The harness could not set the hand up — a corpus problem, not an engine one. */
  | 'harness';

export interface Divergence {
  gameId: string;
  /** 0-based hand within the game. */
  hand: number;
  /** East 1 = 0, South 1 = 4 — Tenhou's numbering, so a log is easy to open at the right hand. */
  kyoku: number;
  kind: DivergenceKind;
  detail: string;
}

export interface ReplayReport {
  games: number;
  hands: number;
  /** Hands the harness deliberately did not replay, by reason. */
  skipped: Map<string, number>;
  divergences: Divergence[];
}

export function emptyReport(): ReplayReport {
  return { games: 0, hands: 0, skipped: new Map(), divergences: [] };
}

// ---------------------------------------------------------------------------
// Wall reconstruction
// ---------------------------------------------------------------------------

/**
 * Indices `dealHands()` hands to the seat sitting `offset` places from the dealer.
 *
 * Three rounds of four, then one each — the 4-4-4-1 order a real deal uses. The engine keeps that
 * order specifically so an imported log can be laid back into it.
 */
function dealtIndices(offset: number): number[] {
  const out: number[] = [];
  for (let round = 0; round < 3; round++) {
    for (let n = 0; n < 4; n++) out.push(round * 16 + offset * 4 + n);
  }
  out.push(48 + offset);
  return out;
}

/** Draws taken from the dead wall after a kan, in order. */
function rinshanDraws(hand: MjlogHand): Set<number> {
  const out = new Set<number>();
  let kanBy: Seat | null = null;
  let index = 0;
  for (const event of hand.events) {
    switch (event.t) {
      case 'draw':
        if (kanBy === event.seat) out.add(index);
        kanBy = null;
        index++;
        break;
      case 'discard':
        kanBy = null;
        index++;
        break;
      case 'call':
        // Only a kan is followed by a replacement draw; a chi or pon is followed by a discard.
        kanBy = event.type === 'chi' || event.type === 'pon' ? null : event.seat;
        break;
      default:
        // `reach`, `dora` and `bye` do not interrupt a kan and its replacement draw. Tenhou writes
        // the ankan dora between the two, so treating these as transparent is not optional.
        break;
    }
  }
  return out;
}

class HarnessError extends Error {}

/**
 * Lay the hand's tiles back into the engine's 136-slot wall.
 *
 * Every slot the engine will read is pinned to what the log says was there. The slots it will
 * never reach — the live wall's untouched tail, and any ura indicator the log had no reason to
 * publish — are filled with whatever tiles are left over, in a fixed order so the reconstruction
 * is deterministic.
 */
function rebuildWall(hand: MjlogHand): TileId[] {
  const tiles = new Array<TileId | null>(TILE_COUNT).fill(null);
  const used = new Set<TileId>();

  const place = (index: number, tile: TileId): void => {
    if (!Number.isInteger(tile) || tile < 0 || tile >= TILE_COUNT) {
      throw new HarnessError(`Tile ${String(tile)} is out of range`);
    }
    if (used.has(tile)) throw new HarnessError(`Tile ${String(tile)} appears twice in the log`);
    if (tiles[index] !== null)
      throw new HarnessError(`Wall slot ${String(index)} is already taken`);
    used.add(tile);
    tiles[index] = tile;
  };

  for (const seat of SEATS) {
    const offset = (seat - hand.dealer + 4) % 4;
    const indices = dealtIndices(offset);
    const dealt = hand.startingHands[seat]!;
    if (dealt.length !== 13)
      throw new HarnessError(`Seat ${String(seat)} was dealt ${String(dealt.length)}`);
    dealt.forEach((tile, n) => {
      place(indices[n]!, tile);
    });
  }

  const rinshan = rinshanDraws(hand);
  let live = DEALT_TILES;
  let replacement = DEAD_WALL_START;
  let index = 0;
  for (const event of hand.events) {
    if (event.t === 'draw') {
      place(rinshan.has(index) ? replacement++ : live++, event.tile);
      index++;
    } else if (event.t === 'discard') {
      index++;
    }
  }
  if (live > DEAD_WALL_START) throw new HarnessError('More live draws than the wall holds');

  // Indicators live at 126, 128, … with their ura partners in the odd slots between.
  const indicators = [hand.firstDoraIndicator];
  for (const event of hand.events) if (event.t === 'dora') indicators.push(event.indicator);
  indicators.forEach((tile, n) => {
    place(DEAD_WALL_START + 4 + n * 2, tile);
  });

  // Ura is only ever published on a riichi win, so most hands leave these slots to the filler.
  // On a double ron only the winner who declared riichi carries the list, and that need not be the
  // first one — take it from whichever winner has it.
  const results = Array.isArray(hand.result) ? hand.result : [];
  const ura = results.find((entry) => entry.uraIndicators.length > 0)?.uraIndicators ?? [];
  ura.forEach((tile, n) => {
    place(DEAD_WALL_START + 5 + n * 2, tile);
  });

  const spare = Array.from({ length: TILE_COUNT }, (_unused, tile) => tile).filter(
    (tile) => !used.has(tile),
  );
  let next = 0;
  for (let slot = 0; slot < TILE_COUNT; slot++) {
    if (tiles[slot] === null) tiles[slot] = spare[next++]!;
  }
  return tiles as TileId[];
}

// ---------------------------------------------------------------------------
// Driving the engine
// ---------------------------------------------------------------------------

/** Tenhou's `seed[0]` counts hands from East 1; the engine keeps round and kyoku apart. */
function roundOf(kyoku: number): Wind {
  return Math.floor(kyoku / 4) as Wind;
}

function kyokuOf(kyoku: number): number {
  return (kyoku % 4) + 1;
}

/**
 * Pick the legal action that means what the log's action meant.
 *
 * `legalActions()` offers **one representative per equivalent choice** — three ordinary 5m in hand
 * are one discard option, not three, because a client picking between identical tiles is picking
 * nothing. A log names a specific physical copy, so an exact match often does not exist and the
 * harness has to translate. What makes that sound is that the classes the engine collapses are
 * exactly the tiles no rule can tell apart: same kind, same redness, same tedashi-vs-tsumogiri.
 *
 * Matching on that signature rather than on the tile id is also a genuine check. If the engine
 * offers no equivalent at all, `applyAction` is handed the log's own tile and throws — which is
 * the legality divergence we want to hear about.
 */
function signatureOf(tiles: readonly TileId[]): string {
  return tiles
    .map((tile) => `${String(kindOf(tile))}${isRedTileId(tile) ? 'r' : ''}`)
    .sort()
    .join('|');
}

function resolveDiscard(state: GameState, seat: Seat, tile: TileId, riichi: boolean): EngineAction {
  const options = legalActions(state, seat).filter(
    (action): action is Extract<EngineAction, { type: 'discard' }> =>
      action.type === 'discard' && (action.riichi === true) === riichi,
  );
  const exact = options.find((action) => action.tile === tile);
  if (exact !== undefined) return exact;

  const drawn = handOf(state, seat).drawn;
  const wantDrawn = tile === drawn;
  const sameTile = (candidate: TileId): boolean =>
    kindOf(candidate) === kindOf(tile) && isRedTileId(candidate) === isRedTileId(tile);

  return (
    options.find((action) => sameTile(action.tile) && (action.tile === drawn) === wantDrawn) ??
    options.find((action) => sameTile(action.tile)) ?? { type: 'discard', tile, riichi }
  );
}

/** The chi or pon the log made, as one of the equivalent calls the engine offers. */
function resolveCall(state: GameState, call: MjlogCall): EngineAction {
  const own = call.tiles.filter((tile) => tile !== call.called);
  if (own.length !== 2) {
    throw new HarnessError(`A ${call.type} that used ${String(own.length)} own tiles`);
  }
  const wanted = signatureOf(own);
  const options = legalActions(state, call.seat).filter(
    (action): action is Extract<EngineAction, { type: 'chi' | 'pon' }> => action.type === call.type,
  );
  return (
    options.find((action) => signatureOf(action.tiles) === wanted) ?? {
      type: call.type as 'chi' | 'pon',
      tiles: [own[0]!, own[1]!],
    }
  );
}

/** The fourth tile a shouminkan added: the one still concealed rather than already in the pon. */
function addedTile(state: GameState, call: MjlogCall): TileId {
  const concealed = handOf(state, call.seat).concealed;
  const added = call.tiles.filter((tile) => concealed.includes(tile));
  if (added.length !== 1) {
    throw new HarnessError(`Shouminkan added ${String(added.length)} tiles from hand`);
  }
  return added[0]!;
}

function closeOpenWindow(state: GameState): void {
  if (state.phase === 'awaiting-calls' || state.phase === 'awaiting-chankan') {
    closeWindowOnTimeout(state);
  }
}

function describe(action: EngineAction): string {
  switch (action.type) {
    case 'discard':
      return `discard ${tileIdToStr(action.tile)}${action.riichi === true ? ' riichi' : ''}`;
    case 'chi':
    case 'pon':
      return `${action.type} ${action.tiles.map(tileIdToStr).join('+')}`;
    case 'shouminkan':
      return `shouminkan ${tileIdToStr(action.tile)}`;
    case 'ankan':
      return `ankan ${kindToStr(action.kind)}`;
    default:
      return action.type;
  }
}

/**
 * Apply an action, and on refusal say enough to diagnose it without re-running anything.
 *
 * A bare "seat 0 cannot discard" is nearly useless in a 10 000-hand run: the interesting part is
 * always *what the engine would have allowed instead*, because the gap between that list and the
 * action Tenhou took is the rule in dispute.
 */
function apply(state: GameState, seat: Seat, action: EngineAction): void {
  try {
    applyAction(state, seat, action);
  } catch (error) {
    const hand = handOf(state, seat);
    const legal = legalActions(state, seat).map(describe).join(', ') || 'nothing';
    throw new Error(
      `${messageOf(error)} — wanted ${describe(action)}; legal: ${legal}; ` +
        `hand ${hand.concealed.map(tileIdToStr).join('')}` +
        `${hand.melds.map((meld) => ` [${meld.tiles.map(tileIdToStr).join('')}]`).join('')}` +
        `${hand.riichi === null ? '' : ' (riichi)'}; wall ${String(wallRemaining(state))}`,
      { cause: error },
    );
  }
}

/** The seat that aborted with nine terminals: the only one whose hand Tenhou reveals. */
function abortingSeat(result: MjlogRyuukyoku, hand: MjlogHand): Seat {
  const revealed = SEATS.filter((seat) => result.revealed[seat] !== null);
  if (revealed.length === 1) return revealed[0]!;
  for (let i = hand.events.length - 1; i >= 0; i--) {
    const event = hand.events[i]!;
    if (event.t === 'draw') return event.seat;
  }
  throw new HarnessError('Kyuushu with no draw before it');
}

/**
 * Apply every action of one hand.
 *
 * The window discipline is the fiddly part. After a discard the engine sits in `awaiting-calls`
 * until every eligible seat has answered; the log only records the seat that actually called, so
 * anything that is *not* a response to the open window closes it with passes first. The same
 * applies to the chankan window a shouminkan opens.
 */
function driveHand(state: GameState, hand: MjlogHand): void {
  let declaringRiichi: Seat | null = null;

  for (const event of hand.events) {
    switch (event.t) {
      case 'reach':
        if (event.step === 1) declaringRiichi = event.seat;
        break;

      // The engine reveals kan dora on its own schedule; that schedule is checked at hand end
      // against the indicator list Tenhou publishes with the win.
      case 'dora':
      case 'bye':
        break;

      case 'draw': {
        closeOpenWindow(state);
        // A replacement draw has already happened inside the kan that caused it.
        if (state.phase === 'awaiting-draw') apply(state, event.seat, { type: 'draw' });
        const drawn = handOf(state, event.seat).drawn;
        if (drawn !== event.tile) {
          throw new HarnessError(
            `Seat ${String(event.seat)} drew ${String(drawn)}, log says ${String(event.tile)}`,
          );
        }
        break;
      }

      case 'discard': {
        closeOpenWindow(state);
        const riichi = declaringRiichi === event.seat;
        declaringRiichi = null;
        apply(state, event.seat, resolveDiscard(state, event.seat, event.tile, riichi));
        break;
      }

      case 'call': {
        let action: EngineAction;
        if (event.type === 'ankan') {
          closeOpenWindow(state);
          action = { type: 'ankan', kind: ankanKind(event) };
        } else if (event.type === 'shouminkan') {
          closeOpenWindow(state);
          action = { type: 'shouminkan', tile: addedTile(state, event) };
        } else if (event.type === 'daiminkan') {
          action = { type: 'daiminkan' };
        } else {
          action = resolveCall(state, event);
        }
        apply(state, event.seat, action);
        break;
      }

      case 'agari':
        if (event.seat === event.from) apply(state, event.seat, { type: 'tsumo' });
        else apply(state, event.seat, { type: 'ron' });
        break;

      case 'ryuukyoku': {
        if (event.reason === 'kyuushu_kyuuhai') {
          apply(state, abortingSeat(event, hand), { type: 'kyuushu' });
          break;
        }
        if (event.reason === 'sanchahou') {
          // Tenhou records who was paid, and on a triple ron nobody was — so the log never says
          // which three seats declared. Reconstruct it from the only seats that legally could.
          for (const seat of SEATS) {
            if (legalActions(state, seat).some((action) => action.type === 'ron')) {
              apply(state, seat, { type: 'ron' });
            }
          }
        }
        closeOpenWindow(state);
        break;
      }
    }
  }
  closeOpenWindow(state);
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function multisetDiff(engine: readonly string[], log: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const name of engine) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const name of log) counts.set(name, (counts.get(name) ?? 0) - 1);
  const extra = [...counts].filter(([, n]) => n > 0).map(([name]) => `+${name}`);
  const missing = [...counts].filter(([, n]) => n < 0).map(([name]) => `-${name}`);
  if (extra.length === 0 && missing.length === 0) return null;
  return [...extra, ...missing].sort().join(' ');
}

interface HandContext {
  gameId: string;
  hand: number;
  kyoku: number;
  report: ReplayReport;
}

function note(ctx: HandContext, kind: DivergenceKind, detail: string): void {
  ctx.report.divergences.push({
    gameId: ctx.gameId,
    hand: ctx.hand,
    kyoku: ctx.kyoku,
    kind,
    detail,
  });
}

/** Han the log claims, dora included — the number a player sees on the result screen. */
function logHan(result: MjlogAgari): number {
  return result.yaku.reduce((sum, entry) => sum + entry.han, 0);
}

function doraCount(result: MjlogAgari, id: number): number {
  return result.yaku.find((entry) => entry.id === id)?.han ?? 0;
}

function compareAgari(ctx: HandContext, state: GameState, expected: MjlogAgari[]): void {
  const outcome = state.outcome;
  if (outcome === null || outcome.kind !== 'agari') {
    note(ctx, 'outcome', `engine ended with ${outcome?.kind ?? 'nothing'}, log has an agari`);
    return;
  }
  if (outcome.winners.length !== expected.length) {
    note(
      ctx,
      'outcome',
      `engine has ${String(outcome.winners.length)} winners, log has ${String(expected.length)}`,
    );
    return;
  }

  for (const want of expected) {
    const got = outcome.winners.find((winner) => winner.seat === want.seat);
    if (got === undefined) {
      note(ctx, 'outcome', `engine has no win for seat ${String(want.seat)}`);
      continue;
    }
    const who = `seat ${String(want.seat)}`;
    const result = got.result;

    if (want.yakuman.length > 0 || result.yakuman.length > 0) {
      const wantNames = want.yakuman.map((id) => engineYaku(id) ?? yakuLabel(id));
      const diff = multisetDiff(dedupe(result.yakuman), dedupe(wantNames));
      if (diff !== null) note(ctx, 'yaku', `${who} yakuman ${diff}`);
    } else {
      const wantNames: string[] = [];
      for (const entry of want.yaku) {
        if (isDoraId(entry.id)) continue;
        const name = engineYaku(entry.id);
        if (name === null) {
          note(ctx, 'yaku', `${who} scored ${yakuLabel(entry.id)}, which this ruleset disables`);
          continue;
        }
        // A yaku worth 2 han in the log and 2 in the engine is one entry on both sides; the han
        // value itself is compared through the total, so repeat only for the wind pairs Tenhou
        // splits and the engine does not.
        wantNames.push(name);
      }
      const diff = multisetDiff(
        result.yaku.map((entry) => entry.name),
        wantNames,
      );
      if (diff !== null) note(ctx, 'yaku', `${who} yaku ${diff}`);

      const wantHan = logHan(want);
      if (result.han !== wantHan) {
        note(ctx, 'han', `${who} han ${String(result.han)} != ${String(wantHan)}`);
      }
      if (result.fu !== want.fu) {
        note(ctx, 'fu', `${who} fu ${String(result.fu)} != ${String(want.fu)}`);
      }
      for (const [label, mine, theirs] of [
        ['dora', result.dora, doraCount(want, TENHOU_DORA)],
        ['ura', result.uraDora, doraCount(want, TENHOU_URA_DORA)],
        ['aka', result.redDora, doraCount(want, TENHOU_RED_DORA)],
      ] as const) {
        if (mine !== theirs) {
          note(ctx, 'han', `${who} ${label} ${String(mine)} != ${String(theirs)}`);
        }
      }
    }

    if (result.points !== want.points) {
      note(ctx, 'points', `${who} points ${String(result.points)} != ${String(want.points)}`);
    }
  }

  const wantDeltas = SEATS.map((seat) =>
    expected.reduce((sum, entry) => sum + entry.scoreDeltas[seat]!, 0),
  );
  compareDeltas(ctx, outcome.scoreDeltas, wantDeltas);

  const first = expected[0]!;
  compareIndicators(ctx, state, first);
}

function dedupe(names: readonly YakuId[] | readonly string[]): string[] {
  return [...new Set(names as readonly string[])];
}

function compareIndicators(ctx: HandContext, state: GameState, result: MjlogAgari): void {
  const mine = doraIndicators(state.wall);
  if (mine.length !== result.doraIndicators.length) {
    note(
      ctx,
      'dora',
      `engine revealed ${String(mine.length)} indicators, log has ${String(result.doraIndicators.length)}`,
    );
    return;
  }
  // Both lists are in reveal order, and the tiles came out of the log in the first place, so a
  // mismatch here means the *timing* of a kan dora flip differs.
  for (let n = 0; n < mine.length; n++) {
    if (mine[n] !== result.doraIndicators[n]) {
      note(
        ctx,
        'dora',
        `indicator ${String(n)} is ${String(mine[n])}, log says ${String(result.doraIndicators[n])}`,
      );
    }
  }
  if (result.uraIndicators.length > 0) {
    const ura = uraIndicators(state.wall);
    if (ura.length !== result.uraIndicators.length) {
      note(
        ctx,
        'dora',
        `engine revealed ${String(ura.length)} ura, log has ${String(result.uraIndicators.length)}`,
      );
    }
  }
}

function compareDeltas(ctx: HandContext, mine: readonly number[], theirs: readonly number[]): void {
  for (const seat of SEATS) {
    if (mine[seat] !== theirs[seat]) {
      note(ctx, 'settlement', `deltas [${mine.join(',')}] != [${theirs.join(',')}]`);
      return;
    }
  }
}

function compareRyuukyoku(ctx: HandContext, state: GameState, expected: MjlogRyuukyoku): void {
  const outcome = state.outcome;
  if (outcome === null || outcome.kind !== 'ryuukyoku') {
    note(ctx, 'outcome', `engine ended with ${outcome?.kind ?? 'nothing'}, log has a draw`);
    return;
  }

  // Tenhou reports nagashi mangan as its own draw type; the engine models it as an exhaustive
  // draw whose payment is replaced, and reports the seats in `nagashi`.
  const mine =
    outcome.reason === 'exhaustive' && outcome.nagashi.length > 0
      ? 'nagashi_mangan'
      : outcome.reason;
  if (mine !== expected.reason) {
    note(ctx, 'outcome', `draw reason ${mine} != ${expected.reason}`);
  }

  if (expected.reason === 'exhaustive') {
    const wantTenpai = SEATS.map((seat) => expected.revealed[seat] !== null);
    for (const seat of SEATS) {
      if (outcome.tenpai[seat] !== wantTenpai[seat]) {
        note(ctx, 'outcome', `tenpai [${outcome.tenpai.join(',')}] != [${wantTenpai.join(',')}]`);
        break;
      }
    }
  }

  compareDeltas(ctx, outcome.scoreDeltas, expected.scoreDeltas);
}

// ---------------------------------------------------------------------------
// Game replay
// ---------------------------------------------------------------------------

/**
 * The engine ruleset a Tenhou table maps to. Only the length ever varies.
 *
 * `source.ts` has already refused any table whose other switches differ — three players, no red
 * fives, no open tanyao — so there is nothing else to translate.
 */
function rulesFor(game: MjlogGame): RuleConfig {
  return { ...STANDARD_RULES, length: game.rules.hanchan ? 'hanchan' : 'tonpuusen' };
}

function skip(report: ReplayReport, reason: string): void {
  report.skipped.set(reason, (report.skipped.get(reason) ?? 0) + 1);
}

/** Replay one game, appending its hands and any divergences to `report`. */
export function replayGame(game: MjlogGame, report: ReplayReport): void {
  report.games++;
  const config = rulesFor(game);

  for (const hand of game.hands) {
    const ctx: HandContext = { gameId: game.id, hand: hand.index, kyoku: hand.kyoku, report };
    const state = createGameState(`corpus:${game.id}`, config);
    state.handIndex = hand.index;
    state.dealerSeat = hand.dealer;
    state.round = roundOf(hand.kyoku);
    state.kyoku = kyokuOf(hand.kyoku);
    state.honba = hand.honba;
    state.riichiSticks = hand.riichiSticks;
    state.scores = [...hand.scores] as GameState['scores'];

    let wall;
    try {
      wall = wallFromTiles(rebuildWall(hand));
    } catch (error) {
      skip(report, 'wall rebuild failed');
      note(ctx, 'harness', `wall rebuild failed: ${messageOf(error)}`);
      continue;
    }

    report.hands++;
    try {
      startHand(state, wall);
      verifyDeal(state, hand);
      driveHand(state, hand);
    } catch (error) {
      note(ctx, error instanceof HarnessError ? 'harness' : 'legality', messageOf(error));
      continue;
    }

    if (Array.isArray(hand.result)) compareAgari(ctx, state, hand.result);
    else compareRyuukyoku(ctx, state, hand.result);

    compareProgression(ctx, state, game, hand);
  }
}

/**
 * The engine dealt exactly what the log says it dealt.
 *
 * Raises rather than recording a divergence: if the wall was rebuilt wrongly then nothing after
 * this point means anything, and a hand that silently replays against the wrong tiles would report
 * a scoring bug that does not exist.
 */
function verifyDeal(state: GameState, hand: MjlogHand): void {
  for (const seat of SEATS) {
    const mine = [...handOf(state, seat).concealed].sort((a, b) => a - b).join(',');
    const theirs = [...hand.startingHands[seat]!].sort((a, b) => a - b).join(',');
    if (mine !== theirs) {
      throw new HarnessError(`Seat ${String(seat)} was dealt [${mine}], log says [${theirs}]`);
    }
  }
  const indicator = doraIndicators(state.wall)[0];
  if (indicator !== hand.firstDoraIndicator) {
    throw new HarnessError(
      `Dora indicator ${String(indicator)} != ${String(hand.firstDoraIndicator)}`,
    );
  }
}

/**
 * The engine's own bookkeeping against the next hand's `<INIT>`.
 *
 * Dealer rotation, honba and stick carryover are decided by `finishHand()` and are invisible to
 * the per-hand comparison — a repeat that should have rotated only shows up as the *next* hand
 * starting with the wrong dealer. On the last hand, `finalPlacements()` is compared to `owari`,
 * which is where uma, oka and the tie-break get checked.
 */
function compareProgression(
  ctx: HandContext,
  state: GameState,
  game: MjlogGame,
  hand: MjlogHand,
): void {
  const next = game.hands[hand.index + 1];
  if (next !== undefined) {
    const mine = {
      dealer: state.dealerSeat,
      honba: state.honba,
      sticks: state.riichiSticks,
      kyoku: (state.round as number) * 4 + state.kyoku - 1,
    };
    const theirs = {
      dealer: next.dealer,
      honba: next.honba,
      sticks: next.riichiSticks,
      kyoku: next.kyoku,
    };
    for (const key of ['dealer', 'honba', 'sticks', 'kyoku'] as const) {
      if (mine[key] !== theirs[key]) {
        note(ctx, 'progression', `next ${key} ${String(mine[key])} != ${String(theirs[key])}`);
      }
    }
    for (const seat of SEATS) {
      if (state.scores[seat] !== next.scores[seat]) {
        note(
          ctx,
          'progression',
          `next scores [${state.scores.join(',')}] != [${next.scores.join(',')}]`,
        );
        break;
      }
    }
    return;
  }

  const owari = Array.isArray(hand.result)
    ? hand.result[hand.result.length - 1]!.owari
    : hand.result.owari;
  if (owari === null || owari.length !== 8) return;

  const placements = finalPlacements(state);
  for (const seat of SEATS) {
    const placement = placements.find((entry) => entry.seat === seat)!;
    const wantScore = owari[seat * 2]! * 100;
    const wantNet = owari[seat * 2 + 1]!;
    if (placement.finalScore !== wantScore) {
      note(
        ctx,
        'progression',
        `final score seat ${String(seat)} ${String(placement.finalScore)} != ${String(wantScore)}`,
      );
    }
    const net = tenhouNet(placement.finalScore, placement.place);
    if (Math.abs(net - wantNet) > 0.05) {
      note(
        ctx,
        'progression',
        `net score seat ${String(seat)} ${String(net)} != ${String(wantNet)} at place ${String(placement.place)}`,
      );
    }
  }
}

/**
 * Tenhou's uma table: `+20 / +10 / −10 / −20`, not this project's `+15 / +5 / −5 / −15`.
 *
 * That difference is a deliberate ruleset choice (`docs/01-ruleset.md` §4), not a bug, so the
 * comparison recomputes the net score from the engine's *placement* under Tenhou's numbers rather
 * than reading `netScore` directly. Everything that can actually be wrong is still checked —
 * placement order, the seat-order tie-break, the leftover riichi sticks and the oka — while the
 * two uma constants are allowed to differ.
 */
const TENHOU_UMA: readonly number[] = [20, 10, -10, -20];
const TENHOU_RETURN_POINTS = 30_000;
const TENHOU_OKA = 20;

function tenhouNet(finalScore: number, place: number): number {
  const net =
    (finalScore - TENHOU_RETURN_POINTS) / 1000 +
    TENHOU_UMA[place - 1]! +
    (place === 1 ? TENHOU_OKA : 0);
  return Math.round(net * 10) / 10;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Group divergences by kind and detail shape, so a report reads as a list of distinct bugs. */
export function summarise(report: ReplayReport): string[] {
  const buckets = new Map<string, { count: number; example: Divergence }>();
  for (const divergence of report.divergences) {
    // Collapse the numbers out of the detail so the same bug in 300 hands is one line.
    const key = `${divergence.kind}: ${divergence.detail.replace(/-?\d+/g, '#')}`;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, { count: 1, example: divergence });
    else bucket.count++;
  }
  return [...buckets]
    .sort((a, b) => b[1].count - a[1].count)
    .map(
      ([key, { count, example }]) =>
        `${String(count).padStart(5)}×  ${key}\n         e.g. ${example.gameId} hand ${String(example.hand)}: ${example.detail}`,
    );
}
