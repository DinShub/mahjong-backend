import { describe, expect, it } from 'vitest';

import { SEATS, STANDARD_RULES } from '@contracts/actions.js';
import { tileIdToStr, tileStrToKind } from '@contracts/tiles.js';
import type { PlayerInfo, Seat } from '@contracts/actions.js';
import type { PlayerView } from '@contracts/views.js';

import { applyAction } from './apply.js';
import { legalActions } from './legal.js';
import {
  botPlayerInfo,
  buildPlayerView,
  promptOptions,
  resolveEngineAction,
  toWireAction,
  unseenCopies,
  visibleCounts,
} from './view.js';
import type { ViewMeta } from './view.js';
import { handOf } from './state.js';
import type { GameState } from './state.js';
import { find, newGame, passAll, playTurn, runHand, stackedGameFrom, tiles } from './testkit.js';

const PLAYERS: PlayerInfo[] = SEATS.map((seat) =>
  botPlayerInfo(`Bot ${String(seat)}`, 'normal', `avatar-${String(seat)}`),
);

function meta(overrides: Partial<ViewMeta> = {}): ViewMeta {
  return { tableId: 't1', seq: 7, players: PLAYERS, ...overrides };
}

function viewFor(
  state: GameState,
  seat: Seat | null,
  overrides: Partial<ViewMeta> = {},
): PlayerView {
  return buildPlayerView(state, seat, meta(overrides));
}

describe('buildPlayerView', () => {
  it('carries the public game state', () => {
    const state = newGame('view-public');
    const view = viewFor(state, 0);

    expect(view.tableId).toBe('t1');
    expect(view.seq).toBe(7);
    expect(view.lastEventSeq).toBe(7);
    expect(view.config).toEqual(STANDARD_RULES);
    expect(view.mySeat).toBe(0);
    expect(view.dealer).toBe(state.dealerSeat);
    expect(view.scores).toEqual([25_000, 25_000, 25_000, 25_000]);
    expect(view.wallRemaining).toBe(70);
    expect(view.doraIndicators).toHaveLength(1);
    expect(view.phase).toBe('awaiting-draw');
    expect(view.pendingPrompt).toBeNull();
  });

  it('shows the viewer their own hand and nobody else theirs', () => {
    const state = newGame('view-hands');
    const view = viewFor(state, 2);

    expect(view.players[2]!.hand).toEqual(handOf(state, 2).concealed.map(tileIdToStr));
    for (const seat of [0, 1, 3] as Seat[]) {
      expect(view.players[seat]!.hand).toBeNull();
      expect(view.players[seat]!.drawn).toBeNull();
      expect(view.players[seat]!.handSize).toBe(13);
    }
  });

  it('gives a spectator no hands at all', () => {
    const state = newGame('view-spectator');
    const view = viewFor(state, null);

    expect(view.mySeat).toBeNull();
    for (const seat of SEATS) expect(view.players[seat]!.hand).toBeNull();
  });

  it('keeps the drawn tile out of `hand` but inside `handSize`', () => {
    const state = newGame('view-drawn');
    applyAction(state, state.turn, { type: 'draw' });
    const seat = state.turn;
    const view = viewFor(state, seat);
    const player = view.players[seat]!;

    const hand = handOf(state, seat);
    expect(player.drawn).toBe(tileIdToStr(hand.drawn!));
    expect(player.handSize).toBe(14);
    // The *copy* that was drawn is the one held out — an identical face still in hand stays listed.
    expect(player.hand).toEqual(
      hand.concealed.filter((tile) => tile !== hand.drawn).map(tileIdToStr),
    );
    expect(player.hand).toHaveLength(13);
  });

  it('reports melds, discards and riichi state', () => {
    const state = stackedGameFrom({
      // Dealer is one tile from tenpai and will riichi; seat 1 pons the discard afterwards.
      hands: ['123m456m789m11p22s', undefined, undefined, undefined],
      draws: '2s',
    });
    applyAction(state, 0, { type: 'draw' });
    const riichi = legalActions(state, 0).find(
      (action) => action.type === 'discard' && action.riichi === true,
    );
    expect(riichi).toBeDefined();
    applyAction(state, 0, riichi!);
    passAll(state);

    const view = viewFor(state, 0);
    expect(view.players[0]!.riichi).toEqual({ declaredOnTurn: 1, ippatsu: true });
    expect(view.players[0]!.discards[0]!.riichiDeclaration).toBe(true);
    expect(view.riichiSticks).toBe(1);
    expect(view.scores[0]).toBe(24_000);
  });

  it('reveals tenpai hands after an exhaustive draw and nothing else', () => {
    const state = newGame('view-exhaustive');
    runHand(state);
    if (state.outcome?.kind !== 'ryuukyoku' || state.outcome.reason !== 'exhaustive') {
      // Tsumogiri play from this seed ends in an exhaustive draw; if a future engine change makes
      // that untrue the assertion below would silently pass on nothing.
      throw new Error(`seed no longer draws exhaustively: ${JSON.stringify(state.outcome)}`);
    }
    const tenpai = state.outcome.tenpai;
    const view = viewFor(state, 0);

    for (const seat of SEATS) {
      expect(view.players[seat]!.isTenpaiRevealed).toBe(tenpai[seat]);
      if (tenpai[seat] === true) expect(view.players[seat]!.hand).not.toBeNull();
      else if (seat !== 0) expect(view.players[seat]!.hand).toBeNull();
    }
  });

  it('defaults connection, clock bank and unknown players', () => {
    const state = newGame('view-defaults');
    const view = buildPlayerView(state, 0, { tableId: 't', seq: 0, players: [] });

    expect(view.players[0]!.connection).toBe('online');
    expect(view.players[0]!.clockBank).toBe(0);
    expect(view.players[0]!.player.isBot).toBe(true);
  });

  it('passes through connection, clock and prompt when supplied', () => {
    const state = newGame('view-meta');
    const prompt = { promptId: 'p1', seat: 1 as Seat, options: [], deadline: 5, bankRemaining: 20 };
    const view = viewFor(state, 1, {
      connections: ['online', 'bot', 'disconnected', 'online'],
      clockBanks: [20, 19, 18, 17],
      prompt,
    });

    expect(view.players[1]!.connection).toBe('bot');
    expect(view.players[2]!.connection).toBe('disconnected');
    expect(view.players[3]!.clockBank).toBe(17);
    expect(view.pendingPrompt).toBe(prompt);
  });

  /**
   * The leak test of `project.spec.ts`, restated for state snapshots: play a whole hand and check
   * every seat's view after every action. A view is the other way hidden information can escape.
   */
  it('never discloses another seat’s concealed tiles', () => {
    const state = newGame('view-leak');
    for (let turn = 0; turn < 60 && state.phase !== 'hand-end'; turn++) {
      for (const viewer of SEATS) {
        const view = viewFor(state, viewer);
        for (const seat of SEATS) {
          if (seat === viewer) continue;
          const player = view.players[seat]!;
          if (player.isTenpaiRevealed) continue;
          expect(player.hand).toBeNull();
          expect(player.drawn).toBeNull();
        }
      }
      playTurn(state);
    }
  });
});

describe('visibleCounts', () => {
  it('counts the viewer’s hand, every pond, every meld and the indicators', () => {
    const state = newGame('view-visible');
    const view = viewFor(state, 0);
    const counts = visibleCounts(view);

    let total = 0;
    for (const count of counts) total += count;
    // 13 in hand + 1 dora indicator; no discards or melds yet.
    expect(total).toBe(14);
    expect(counts[tileStrToKind(view.doraIndicators[0]!)]).toBeGreaterThanOrEqual(1);
  });

  it('counts a called tile once, in the meld rather than the pond', () => {
    const state = stackedGameFrom({
      hands: ['19m19p19s1234567z', '111z456m789m1234p'],
      draws: '5s',
    });
    applyAction(state, 0, { type: 'draw' });
    applyAction(state, 0, { type: 'discard', tile: tiles('1z')[0]! });
    const pon = find(legalActions(state, 1), 'pon');
    expect(pon).toBeDefined();
    applyAction(state, 1, pon!);

    const counts = visibleCounts(viewFor(state, 1));
    // Four 1z: three in the meld plus the copy seat 1 still holds — but only three physical tiles
    // moved, so the pond entry must not add a fourth.
    expect(counts[tileStrToKind('1z')]).toBe(4);
  });

  it('reports unseen copies as 4 minus visible', () => {
    const counts = visibleCounts(viewFor(newGame('view-unseen'), 0));
    for (let kind = 0; kind < 34; kind++) {
      expect(unseenCopies(counts, kind)).toBe(4 - counts[kind]!);
    }
  });
});

describe('wire actions', () => {
  it('round-trips every action type', () => {
    expect(toWireAction({ type: 'draw' })).toEqual({ type: 'draw' });
    expect(toWireAction({ type: 'discard', tile: 16 })).toEqual({ type: 'discard', tile: '0m' });
    expect(toWireAction({ type: 'discard', tile: 17, riichi: true })).toEqual({
      type: 'discard',
      tile: '5m',
      riichi: true,
    });
    expect(toWireAction({ type: 'chi', tiles: [0, 4] })).toEqual({
      type: 'chi',
      tiles: ['1m', '2m'],
    });
    expect(toWireAction({ type: 'pon', tiles: [0, 1] })).toEqual({
      type: 'pon',
      tiles: ['1m', '1m'],
    });
    expect(toWireAction({ type: 'shouminkan', tile: 8 })).toEqual({
      type: 'shouminkan',
      tile: '3m',
    });
    expect(toWireAction({ type: 'ankan', kind: 5 })).toEqual({ type: 'ankan', kind: 5 });
    for (const type of ['daiminkan', 'tsumo', 'ron', 'kyuushu', 'pass', 'auto-discard'] as const) {
      expect(toWireAction({ type })).toEqual({ type });
    }
  });

  it('drops server-only actions from prompt options', () => {
    const state = newGame('view-options');
    applyAction(state, state.turn, { type: 'draw' });
    const legal = legalActions(state, state.turn);
    const options = promptOptions(legal);

    expect(legal.some((action) => action.type === 'auto-discard')).toBe(true);
    expect(options.some((action) => action.type === 'auto-discard')).toBe(false);
    expect(promptOptions([{ type: 'draw' }])).toEqual([]);
  });

  it('collapses the drawn tile and its twin into one option', () => {
    const state = stackedGameFrom({ hands: ['1112345678999m'], draws: '9m' });
    applyAction(state, 0, { type: 'draw' });
    const legal = legalActions(state, 0);
    const discards = legal.filter((action) => action.type === 'discard');
    const wire = promptOptions(legal).filter((action) => action.type === 'discard');

    const strs = new Set(discards.map((action) => tileIdToStr(action.tile)));
    // Same faces offered, fewer buttons: the engine's duplicate copies collapse.
    expect(new Set(wire.map((action) => action.tile))).toEqual(strs);
    expect(wire.length).toBeLessThanOrEqual(discards.length);
  });

  it('resolves a wire discard to the drawn copy when both are legal', () => {
    // 1m in hand, another 1m drawn: two engine discards, one wire option.
    const state = stackedGameFrom({ hands: ['1m2m3m4m5m6m7m8m9m1p2p3p1z'], draws: '1m' });
    applyAction(state, 0, { type: 'draw' });
    const drawn = handOf(state, 0).drawn!;

    const resolved = resolveEngineAction(state, 0, { type: 'discard', tile: '1m' });
    expect(resolved).toEqual({ type: 'discard', tile: drawn });
  });

  it('resolves calls by tile face regardless of order', () => {
    const state = stackedGameFrom({
      hands: ['19m19p19s1234567z', '111z456m789m1234p'],
      draws: '5s',
    });
    applyAction(state, 0, { type: 'draw' });
    applyAction(state, 0, { type: 'discard', tile: tiles('1z')[0]! });

    const resolved = resolveEngineAction(state, 1, { type: 'pon', tiles: ['1z', '1z'] });
    expect(resolved?.type).toBe('pon');
  });

  it('returns null for an action that is not legal', () => {
    const state = newGame('view-illegal');
    expect(resolveEngineAction(state, 0, { type: 'ron' })).toBeNull();
    expect(resolveEngineAction(state, 1, { type: 'draw' })).toBeNull();
  });

  it('accepts a pre-computed legal list', () => {
    const state = newGame('view-legal-list');
    const legal = legalActions(state, 0);
    expect(resolveEngineAction(state, 0, { type: 'draw' }, legal)).toEqual({ type: 'draw' });
  });
});

/**
 * The waits a player is shown.
 *
 * `docs/07-frontend.md` §1 puts this on the server — *"whether a wait exists … comes from the
 * server"* — so these are the assertions standing between a player and a UI that tells them they
 * can ron when they cannot.
 */
describe('myWaits', () => {
  /** `123m456p789s11z` + `456s`: a shanpon on 1z/… no — a clean two-sided wait on 3s/6s. */
  const RYANMEN = '123m456p45s11z999s';

  it('is null for a spectator, who has no hand to wait with', () => {
    const state = newGame('waits-spectator');
    expect(viewFor(state, null).myWaits).toBeNull();
  });

  it('lists the tiles that complete the hand', () => {
    const state = stackedGameFrom({ hands: [RYANMEN] });
    const waits = viewFor(state, 0).myWaits!;
    expect(waits.tiles).toEqual(['3s', '6s']);
    expect(waits.furiten).toBe(false);
    expect(waits.inMyDiscards).toEqual([]);
  });

  it('is empty when the hand is not tenpai', () => {
    // Thirteen isolated tiles: too few yaochuu for kokushi, no pairs for chiitoi, nothing
    // approaching four sets. (A near-kokushi hand looks not-tenpai and is not — it waits on the
    // one honour it lacks, which is how the first draft of this test fooled itself.)
    const state = stackedGameFrom({ hands: ['147m147p147s1234z'] });
    const waits = viewFor(state, 0).myWaits!;
    expect(waits.tiles).toEqual([]);
    expect(waits.furiten).toBe(false);
  });

  it('answers the 13-tile question while the seat is holding a draw', () => {
    // Between drawing and discarding the hand is 14 tiles and completes nothing; the useful
    // answer is the wait kept by tsumogiri, and it must not blink out while the player thinks.
    const state = stackedGameFrom({ hands: [RYANMEN], draws: '1z' });
    applyAction(state, 0, { type: 'draw' });
    expect(handOf(state, 0).drawn).not.toBeNull();
    expect(viewFor(state, 0).myWaits!.tiles).toEqual(['3s', '6s']);
  });

  it('marks the waits it has already discarded, and reports furiten', () => {
    const state = stackedGameFrom({ hands: [RYANMEN], draws: '3s 1m' });
    // Draw one of my own winning tiles and throw it: that is furiten, permanently.
    applyAction(state, 0, { type: 'draw' });
    applyAction(state, 0, { type: 'discard', tile: tiles('3s')[0]! });

    const waits = viewFor(state, 0).myWaits!;
    expect(waits.tiles).toEqual(['3s', '6s']);
    expect(waits.inMyDiscards).toEqual(['3s']);
    // Furiten is a property of the hand: ron is blocked on 6s too, not only on the tile thrown.
    expect(waits.furiten).toBe(true);
  });

  it('reports furiten even when no wait is in the pond', () => {
    // Temporary furiten — passing on a ron — blocks the same way and leaves the pond innocent.
    const state = stackedGameFrom({ hands: [RYANMEN] });
    handOf(state, 0).isTemporaryFuriten = true;

    const waits = viewFor(state, 0).myWaits!;
    expect(waits.inMyDiscards).toEqual([]);
    expect(waits.furiten).toBe(true);
  });

  it('never reports a wait the engine would refuse to pay', () => {
    // The property that matters: whatever is displayed, `legalActions` must agree that ron is or
    // is not available. Play a hand out and check the two never disagree about furiten.
    const state = newGame('waits-agree');
    for (let turn = 0; turn < 40 && state.phase !== 'hand-end'; turn++) {
      for (const seat of SEATS) {
        const waits = viewFor(state, seat).myWaits!;
        const hand = handOf(state, seat);
        expect(waits.furiten).toBe(hand.isFuriten || hand.isTemporaryFuriten);
        // Everything listed as discarded really is in this seat's own pond.
        for (const tile of waits.inMyDiscards) {
          expect(hand.discards.some((discard) => tileIdToStr(discard.tile) === tile)).toBe(true);
        }
      }
      playTurn(state);
    }
  });
});
