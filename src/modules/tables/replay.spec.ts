/**
 * The replay half of crash recovery.
 *
 * This is where M1's deferred *"`fold(events) === state` replay equivalence"* is finally answered
 * — not by folding events, but by showing that replaying the *actions* regenerates the events
 * exactly. `tasks/backlog.md` M1: *"a real event folder is a second engine and belongs with M3's
 * crash recovery, which is what actually needs it."*
 *
 * The games below are played by the same table actor production uses, so what is replayed is a
 * real log rather than a hand-written one.
 */

import { describe, expect, it } from 'vitest';

import { SEATS, STANDARD_RULES } from '@contracts/actions.js';
import type { GameEvent, PlayerInfo } from '@contracts/actions.js';
import { botPlayerInfo } from '@engine/view.js';
import type { LoggedAction } from '@infra/mongo/records.js';
import { INSTANT_PACING, INSTANT_TIMERS } from '@modules/bots/index.js';

import { eventsAgree, replayGame } from './replay.js';
import { Table } from './table.js';
import type { TablePersistence } from './table-persistence.js';
import { RecordingSink } from './table-sink.js';

const TABLE_ID = '65a1b2c3d4e5f60718293a4b';
const GAME_ID = '65a1b2c3d4e5f60718290000';

/**
 * The config the table actually plays with.
 *
 * `Table` overrides `length` on whatever config it is given, so `STANDARD_RULES` (a hanchan) is
 * **not** what a tonpuusen table runs — and the `game-start` event carries the config, so replaying
 * with the wrong one diverges on the first event. Production reads it back from `games.config`,
 * which is the config that was stored; a test has to be as careful.
 */
const CONFIG = { ...STANDARD_RULES, length: 'tonpuusen' } as const;

interface PlayedGame {
  seed: string;
  players: PlayerInfo[];
  events: GameEvent[];
  actions: LoggedAction[];
  finalScores: number[];
  hands: number;
}

/** Play a whole game with four bots and keep what the write path would have stored. */
async function playGame(seed: string): Promise<PlayedGame> {
  const events: { seq: number; event: GameEvent }[] = [];
  const actions: LoggedAction[] = [];
  const persistence: TablePersistence = {
    gameStarted: () => Promise.resolve(GAME_ID),
    record: (_gameId, batch, batchActions) => {
      events.push(...batch);
      actions.push(...batchActions);
    },
    handEnded: () => Promise.resolve(),
    gameEnded: () => Promise.resolve(),
  };

  const players = SEATS.map((seat) => botPlayerInfo(`Bot ${String(seat + 1)}`, 'normal'));
  const sink = new RecordingSink();
  const table = new Table({
    tableId: TABLE_ID,
    length: 'tonpuusen',
    config: CONFIG,
    seats: SEATS.map((seat) => ({
      seat,
      config: { fill: 'bot', botLevel: 'normal' },
      userId: null,
      player: players[seat]!,
    })),
    seed,
    sink,
    persistence,
    botPacing: INSTANT_PACING,
    botTimers: INSTANT_TIMERS,
  });

  table.enqueue({ kind: 'start' });
  for (let round = 0; round < 60_000 && table.currentStatus !== 'finished'; round++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (table.currentStatus !== 'finished') throw new Error('the fixture game did not finish');
  table.dispose();

  return {
    seed,
    players,
    events: events.map((entry) => entry.event),
    actions,
    finalScores: [...table.viewFor(null).scores],
    hands: sink.events.filter((message) => message.event.t === 'hand-start').length,
  };
}

describe('replayGame', () => {
  it('regenerates a whole game, event for event, from its actions', async () => {
    const game = await playGame('replay-spec-1');
    expect(game.actions.length).toBeGreaterThan(200);
    expect(game.hands).toBeGreaterThanOrEqual(4);

    const replay = replayGame({
      seed: game.seed,
      config: CONFIG,
      players: game.players,
      actions: game.actions,
    });

    expect(replay.error).toBeNull();
    expect(replay.applied).toBe(game.actions.length);
    // The strongest statement M1 asked for: same seed plus same actions, same events.
    expect(replay.events).toEqual(game.events);
    expect(replay.state.gameOver).toBe(true);
    expect([...replay.state.scores]).toEqual(game.finalScores);
  }, 60_000);

  it('rebuilds an unfinished game from a truncated log', async () => {
    const game = await playGame('replay-spec-2');
    const kept = game.actions.slice(0, Math.floor(game.actions.length * 0.6));

    const replay = replayGame({
      seed: game.seed,
      config: CONFIG,
      players: game.players,
      actions: kept,
    });

    expect(replay.error).toBeNull();
    expect(replay.state.gameOver).toBe(false);
    // A crash loses the tail of the write buffer, so the replay runs *ahead* of what was stored:
    // that is allowed, and it is the whole reason `eventsAgree` compares only the stored prefix.
    const storedPrefix = game.events.slice(0, replay.events.length - 3);
    expect(eventsAgree(replay.events, storedPrefix)).toEqual({ agrees: true, divergedAt: null });
    // …and the events it did regenerate are the same ones.
    expect(replay.events.slice(0, storedPrefix.length)).toEqual(storedPrefix);
  }, 60_000);

  it('gives the current hand’s events back, for the counters that are not in the state', async () => {
    const game = await playGame('replay-spec-3');
    const kept = game.actions.slice(0, Math.floor(game.actions.length * 0.5));
    const replay = replayGame({
      seed: game.seed,
      config: CONFIG,
      players: game.players,
      actions: kept,
    });

    // `handEvents` starts at the hand in progress, so `games.hands[]` can be rebuilt for it.
    expect(replay.handEvents[0]?.t).toBe('hand-start');
    expect(replay.handEvents.filter((event) => event.t === 'hand-start')).toHaveLength(1);
    expect(replay.handEvents.at(-1)).toBe(replay.events.at(-1));
  }, 60_000);

  it('reports an unapplicable action instead of throwing', () => {
    const players = SEATS.map((seat) => botPlayerInfo(`Bot ${String(seat + 1)}`, 'normal'));
    const replay = replayGame({
      seed: 'replay-spec-4',
      config: CONFIG,
      players,
      // Seat 3 cannot discard on seat 0's turn; a log claiming otherwise is not this engine's.
      actions: [{ seat: 3, action: { type: 'discard', tile: 0 } }],
    });

    expect(replay.error).toContain('seat 3');
    expect(replay.applied).toBe(0);
    // A game that cannot be replayed is a *result*, not an exception: the caller abandons it
    // rather than failing the boot.
    expect(replay.state.gameOver).toBe(false);
  });

  it('catches a log that disagrees with the engine', async () => {
    const game = await playGame('replay-spec-5');
    const replay = replayGame({
      seed: game.seed,
      config: CONFIG,
      players: game.players,
      actions: game.actions,
    });

    // One doctored event is enough: this is the check that stopped a recovered game resuming from
    // a position it never actually reached.
    const tampered = structuredClone(game.events);
    const target = tampered.findIndex((event) => event.t === 'discard');
    (tampered[target] as Extract<GameEvent, { t: 'discard' }>).tile = '9z' as never;

    expect(eventsAgree(replay.events, tampered)).toEqual({ agrees: false, divergedAt: target });
    // A log longer than the replay means the actions do not account for what the game emitted.
    expect(eventsAgree(replay.events.slice(0, 5), game.events).agrees).toBe(false);
  }, 60_000);
});
