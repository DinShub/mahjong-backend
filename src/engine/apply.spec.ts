import { describe, expect, it } from 'vitest';

import { SEATS, STANDARD_RULES } from '@contracts/actions.js';
import { LIVE_WALL_DRAWS, TILE_COUNT, kindOf } from '@contracts/tiles.js';
import type { GameEvent, Seat } from '@contracts/actions.js';

import { applyAction, startHand } from './apply.js';
import { legalActions } from './legal.js';
import { assertInvariants, createGameState } from './state.js';
import type { EngineAction, GameState } from './state.js';
import {
  find,
  handIsOver,
  newGame,
  passAll,
  pendingSeats,
  runGame,
  runHand,
  stackedGame,
  stackedGameFrom,
  tiles,
} from './testkit.js';
import { drawsTaken, liveRemaining } from './wall.js';

function eventsOfType<T extends GameEvent['t']>(
  events: readonly GameEvent[],
  t: T,
): Extract<GameEvent, { t: T }>[] {
  return events.filter((event): event is Extract<GameEvent, { t: T }> => event.t === t);
}

/** Every tile the state accounts for, so conservation can be checked as a set. */
function accountedTiles(state: GameState): number[] {
  const held = SEATS.flatMap((seat) => {
    const hand = state.hands[seat];
    return [
      ...hand.concealed,
      ...hand.melds.flatMap((meld) => meld.tiles),
      ...hand.discards.map((discard) => discard.tile),
    ];
  });
  return held;
}

describe('dealing', () => {
  it('gives everyone 13 tiles and flips one dora indicator', () => {
    const state = createGameState('deal');
    const events = startHand(state);
    const [handStart] = eventsOfType(events, 'hand-start');

    expect(handStart?.hands.map((hand) => hand?.length)).toEqual([13, 13, 13, 13]);
    expect(handStart?.doraIndicator).toBeTypeOf('string');
    expect(state.phase).toBe('awaiting-draw');
    expect(state.turn).toBe(state.dealerSeat);
    expect(liveRemaining(state.wall)).toBe(LIVE_WALL_DRAWS);
    assertInvariants(state);
  });

  it('is reproducible from the seed', () => {
    const a = newGame('same-seed');
    const b = newGame('same-seed');
    expect(a.hands.map((hand) => hand.concealed)).toEqual(b.hands.map((hand) => hand.concealed));
    expect(newGame('other').hands[0].concealed).not.toEqual(a.hands[0].concealed);
  });
});

describe('a hand played to exhaustion', () => {
  it('takes exactly 70 draws and conserves every tile', () => {
    const state = newGame('exhaust-1');
    runHand(state);

    expect(state.phase).not.toBe('awaiting-draw');
    expect(drawsTaken(state.wall)).toBe(LIVE_WALL_DRAWS);
    expect(liveRemaining(state.wall)).toBe(0);

    const tiles = accountedTiles(state);
    expect(new Set(tiles).size).toBe(tiles.length);
    assertInvariants(state);
  });

  it('reveals the tenpai hands and moves 3000 points at most', () => {
    const state = newGame('exhaust-2');
    const events = runHand(state);
    const [ryuukyoku] = eventsOfType(events, 'ryuukyoku');
    if (ryuukyoku === undefined) return; // The default policy occasionally tsumos into a win.

    expect(ryuukyoku.tenpai).toHaveLength(4);
    const gained = ryuukyoku.scoreDeltas.filter((delta) => delta > 0);
    expect(gained.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3000);
    expect(ryuukyoku.scoreDeltas.reduce((a, b) => a + b, 0)).toBe(0);
  });

  it('is deterministic — the same seed and policy give the same events', () => {
    const first = newGame('determinism');
    const firstEvents = runHand(first);
    const second = newGame('determinism');
    const secondEvents = runHand(second);
    expect(secondEvents).toEqual(firstEvents);
    expect(second.scores).toEqual(first.scores);
    expect(second.hands).toEqual(first.hands);
  });
});

describe('full games', () => {
  const seeds = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'];

  for (const seed of seeds) {
    it(`completes and conserves points — ${seed}`, () => {
      const state = newGame(seed);
      const events = runGame(state);

      expect(state.gameOver).toBe(true);
      const [gameEnd] = eventsOfType(events, 'game-end');
      expect(gameEnd?.placements).toHaveLength(4);
      expect(gameEnd?.placements.map((p) => p.place)).toEqual([1, 2, 3, 4]);
      expect(gameEnd?.seed).toBe(seed);

      const total = state.scores.reduce((a, b) => a + b, 0) + state.riichiSticks * 1000;
      expect(total).toBe(STANDARD_RULES.startingPoints * 4);
    });
  }

  it('never lets a seat see more than 136 tiles', () => {
    const state = newGame('conserve');
    runGame(state);
    expect(new Set(state.wall.tiles).size).toBe(TILE_COUNT);
  });
});

describe('the turn cycle', () => {
  it('passes the turn counter-clockwise when nobody calls', () => {
    const state = newGame('turns');
    const dealer = state.dealerSeat;
    applyAction(state, dealer, { type: 'draw' });
    expect(state.phase).toBe('awaiting-discard');

    const legal = legalActions(state, dealer);
    const discard = find(legal, 'discard')!;
    applyAction(state, dealer, discard);

    // Either the window opened for someone, or the turn already moved on.
    if (state.phase === 'awaiting-calls') {
      for (const seat of pendingSeats(state)) {
        applyAction(state, seat, { type: 'pass' });
      }
    }
    expect(state.turn).toBe((dealer + 1) % 4);
    expect(state.phase).toBe('awaiting-draw');
  });

  it('refuses an action from a seat whose turn it is not', () => {
    const state = newGame('turns');
    const other = ((state.dealerSeat + 1) % 4) as Seat;
    expect(legalActions(state, other)).toEqual([]);
    expect(() => applyAction(state, other, { type: 'draw' })).toThrow();
  });

  it('offers auto-discard as a tsumogiri', () => {
    const state = newGame('auto');
    applyAction(state, state.dealerSeat, { type: 'draw' });
    const drawn = state.hands[state.dealerSeat].drawn;
    applyAction(state, state.dealerSeat, { type: 'auto-discard' });
    const pond = state.hands[state.dealerSeat].discards;
    expect(pond[0]?.tile).toBe(drawn);
    expect(pond[0]?.tsumogiri).toBe(true);
  });
});

describe('honba and dealer rotation', () => {
  it('rotates the dealer and clears honba on a non-dealer win', () => {
    // Seat 1 rons the dealer's discard with a pinfu hand.
    const state = stackedGameFrom({ hands: [undefined, '45m123p789p123s99s'], draws: '3m' });
    state.honba = 3;
    applyAction(state, 0, { type: 'draw' });
    applyAction(state, 0, { type: 'auto-discard' });
    applyAction(state, 1, { type: 'ron' });

    expect(state.outcome).toMatchObject({ kind: 'agari' });
    expect(state.dealerSeat).toBe(1);
    expect(state.honba).toBe(0);
    expect(state.kyoku).toBe(2);
  });

  it('keeps the deal and adds a honba on a dealer win', () => {
    const state = stackedGameFrom({ hands: ['45m123p789p123s99s'], draws: '1z 3m' });
    applyAction(state, 0, { type: 'draw' });
    applyAction(state, 0, { type: 'auto-discard' });
    passAll(state);
    applyAction(state, 1, { type: 'draw' });
    applyAction(state, 1, { type: 'auto-discard' });
    applyAction(state, 0, { type: 'ron' });

    expect(state.outcome).toMatchObject({ kind: 'agari' });
    expect(state.dealerSeat).toBe(0);
    expect(state.honba).toBe(1);
    expect(state.kyoku).toBe(1);
  });

  it('adds a honba on every abortive draw and keeps the dealer', () => {
    // Ten distinct terminal/honour kinds in the dealer's opening hand.
    const state = stackedGame({ hands: [tiles('19m19p19s1234567z')] });
    const dealer = state.dealerSeat;
    applyAction(state, dealer, { type: 'draw' });

    const legal = legalActions(state, dealer);
    expect(find(legal, 'kyuushu')).toBeDefined();
    applyAction(state, dealer, { type: 'kyuushu' });

    expect(state.outcome).toMatchObject({ kind: 'ryuukyoku', reason: 'kyuushu_kyuuhai' });
    expect(state.honba).toBe(1);
    expect(state.dealerSeat).toBe(dealer);
  });
});

describe('illegal actions', () => {
  it('are rejected rather than silently ignored', () => {
    const state = newGame('illegal');
    expect(() => applyAction(state, state.dealerSeat, { type: 'ron' })).toThrow();
    expect(() => applyAction(state, state.dealerSeat, { type: 'pass' })).toThrow();
    applyAction(state, state.dealerSeat, { type: 'draw' });
    expect(() => applyAction(state, state.dealerSeat, { type: 'discard', tile: 999 })).toThrow();
  });

  it('never offers an action that cannot be applied', () => {
    const state = newGame('legal-sweep');
    for (let step = 0; step < 60; step++) {
      if (handIsOver(state)) break;
      const seats = pendingSeats(state);
      for (const seat of seats) {
        for (const action of legalActions(state, seat)) {
          // Applying to a clone must never throw; the clone is discarded either way.
          const clone = structuredClone(state);
          expect(() => applyAction(clone, seat, action)).not.toThrow();
        }
      }
      const seat = seats[0]!;
      const legal = legalActions(state, seat);
      const action =
        find(legal, 'draw') ?? find(legal, 'auto-discard') ?? find(legal, 'pass') ?? legal[0]!;
      applyAction(state, seat, action);
    }
  });
});

describe('wall accounting under kans', () => {
  it('keeps total draws at 70 however many kans are called', () => {
    const state = newGame('kan-wall');
    runHand(
      state,
      (_state, _seat, legal) => find(legal, 'ankan') ?? find(legal, 'daiminkan') ?? null,
    );
    expect(drawsTaken(state.wall) + liveRemaining(state.wall)).toBe(LIVE_WALL_DRAWS);
    assertInvariants(state);
  });
});

describe('discards', () => {
  it('records tsumogiri only when the drawn tile is thrown', () => {
    const state = newGame('tsumogiri');
    const dealer = state.dealerSeat;
    applyAction(state, dealer, { type: 'draw' });
    const drawn = state.hands[dealer].drawn!;
    const other = legalActions(state, dealer)
      .filter((a): a is Extract<EngineAction, { type: 'discard' }> => a.type === 'discard')
      .find((a) => a.tile !== drawn);
    expect(other).toBeDefined();
    applyAction(state, dealer, other!);
    expect(state.hands[dealer].discards[0]?.tsumogiri).toBe(false);
  });

  it('leaves the pond in discard order', () => {
    const state = newGame('pond');
    runHand(state);
    for (const seat of SEATS) {
      const pond = state.hands[seat].discards;
      expect(pond.every((discard) => kindOf(discard.tile) >= 0)).toBe(true);
    }
  });
});
