import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STANDARD_RULES } from '@contracts/actions.js';
import type { GameEvent, Placement } from '@contracts/actions.js';
import { loadConfig } from '@infra/config/app-config.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import {
  MemoryGameEventsRepository,
  MemoryGamesRepository,
  MemoryStore,
} from '@infra/mongo/memory-repositories.js';
import { botPlayerInfo } from '@engine/view.js';
import type { GameHandRecord } from '@infra/mongo/records.js';

import { EVENTS_PER_BUCKET, FLUSH_INTERVAL_MS, GameRecorder } from './game-recorder.service.js';

const logger = new AppLogger(
  loadConfig({
    NODE_ENV: 'test',
    MONGODB_URI: 'mongodb://127.0.0.1:1/x',
    MONGODB_DB: 'x',
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    CORS_ORIGINS: 'http://localhost:4200',
    SOCKET_ORIGINS: 'http://localhost:4200',
    LOG_LEVEL: 'silent',
  }),
);

const TABLE_ID = '65a1b2c3d4e5f60718293a4b';

function discard(seq: number): { seq: number; event: GameEvent } {
  return {
    seq,
    event: { t: 'discard', seat: 0, tile: '1m', tsumogiri: false, riichi: false },
  };
}

function hand(index: number): GameHandRecord {
  return {
    index,
    round: 0,
    kyoku: index + 1,
    honba: 0,
    dealer: 0,
    result: 'ryuukyoku',
    ryuukyokuReason: 'exhaustive',
    tenpaiAtDraw: [true, false, false, false],
    scoreDeltas: [3000, -1000, -1000, -1000],
    scoresAfter: [28_000, 24_000, 24_000, 24_000],
    turns: 17,
    riichi: [],
    called: [],
  };
}

describe('GameRecorder', () => {
  let store: MemoryStore;
  let recorder: GameRecorder;
  let gameId: string;

  beforeEach(async () => {
    vi.useFakeTimers();
    store = new MemoryStore();
    recorder = new GameRecorder(
      new MemoryGamesRepository(store),
      new MemoryGameEventsRepository(store),
      logger,
    );
    gameId =
      (await recorder.gameStarted({
        tableId: TABLE_ID,
        config: STANDARD_RULES,
        length: 'hanchan',
        seedHash: 'a'.repeat(64),
        isPrivate: false,
        players: [0, 1, 2, 3].map((seat) => ({
          userId: null,
          info: botPlayerInfo(`Bot ${String(seat + 1)}`, 'normal'),
        })),
      })) ?? '';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates the game document at start, with no seed', async () => {
    const game = await new MemoryGamesRepository(store).findById(gameId);
    expect(game?.status).toBe('in_progress');
    // `docs/09-database.md`: the seed is written only when the status becomes `finished`.
    expect(game?.seed).toBeNull();
    expect(game?.tableId).toBe(TABLE_ID);
    expect(game?.players.map((player) => player.displayName)).toEqual([
      'Bot 1',
      'Bot 2',
      'Bot 3',
      'Bot 4',
    ]);
  });

  it('buffers mid-hand and flushes on the two-second timer', async () => {
    recorder.record(gameId, [discard(1), discard(2)], [{ seat: 0, action: { type: 'draw' } }]);
    // Nothing yet: an ordinary discard is not worth a round trip to Atlas.
    expect(store.gameEvents.get(gameId)).toBeUndefined();

    await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
    expect(store.gameEvents.get(gameId)?.[0]?.count).toBe(2);
  });

  it('flushes an agari immediately, without waiting for the timer', async () => {
    const agari: { seq: number; event: GameEvent } = {
      seq: 1,
      event: {
        t: 'agari',
        winners: [],
        scores: [25_000, 25_000, 25_000, 25_000],
        scoreDeltas: [0, 0, 0, 0],
      },
    };
    recorder.record(gameId, [agari], []);
    await vi.advanceTimersByTimeAsync(0);
    // `docs/06-backend.md` §3: *"immediately on any `agari` / `ryuukyoku`"* — the events a player
    // would notice missing are the ones that never sit in a buffer.
    expect(store.gameEvents.get(gameId)?.[0]?.count).toBe(1);
  });

  it('awaits the flush at a hand boundary and appends the summary', async () => {
    recorder.record(gameId, [discard(1), discard(2)], []);
    await recorder.handEnded(gameId, hand(0));

    // *"Flushes are awaited at hand boundaries (so a crash loses at most a partial hand)."*
    expect(store.gameEvents.get(gameId)?.[0]?.count).toBe(2);
    const game = await new MemoryGamesRepository(store).findById(gameId);
    expect(game?.hands).toHaveLength(1);
    expect(game?.hands[0]?.turns).toBe(17);
  });

  it('opens a new bucket every 200 events', async () => {
    for (let batch = 0; batch < 5; batch++) {
      const events = Array.from({ length: 100 }, (_, index) => discard(batch * 100 + index + 1));
      recorder.record(gameId, events, []);
      await recorder.flush(gameId);
    }
    const buckets = store.gameEvents.get(gameId) ?? [];
    expect(buckets.map((bucket) => bucket.count)).toEqual([
      EVENTS_PER_BUCKET,
      EVENTS_PER_BUCKET,
      100,
    ]);
    expect(buckets[0]?.seqFrom).toBe(1);
    expect(buckets[1]?.seqTo).toBe(400);
  });

  it('finalises the game, derives stats from hands[] and is idempotent', async () => {
    const games = new MemoryGamesRepository(store);
    const user = '65a1b2c3d4e5f60718294000';
    const withHuman =
      (await recorder.gameStarted({
        tableId: TABLE_ID,
        config: STANDARD_RULES,
        length: 'hanchan',
        seedHash: 'b'.repeat(64),
        isPrivate: false,
        players: [
          {
            userId: user,
            info: {
              userId: user,
              displayName: 'Human',
              avatarId: 'default',
              isBot: false,
              botLevel: null,
            },
          },
          ...[1, 2, 3].map((seat) => ({
            userId: null,
            info: botPlayerInfo(`Bot ${String(seat + 1)}`, 'normal'),
          })),
        ],
      })) ?? '';

    await recorder.handEnded(withHuman, hand(0));
    await recorder.handEnded(withHuman, {
      ...hand(1),
      result: 'tsumo',
      ryuukyokuReason: undefined,
      winners: [
        {
          seat: 0,
          from: 0,
          han: 3,
          fu: 30,
          points: 5_800,
          yaku: [{ id: 'riichi', han: 1 }],
          yakuman: [],
          dora: 1,
          uraDora: 0,
          redDora: 0,
          limitName: null,
        },
      ],
      riichi: [0],
      called: [],
    });

    const placements: Placement[] = [
      { seat: 0, place: 1, finalScore: 40_000, netScore: 25 },
      { seat: 1, place: 2, finalScore: 25_000, netScore: 0 },
      { seat: 2, place: 3, finalScore: 20_000, netScore: -15 },
      { seat: 3, place: 4, finalScore: 15_000, netScore: -20 },
    ];
    const input = {
      placements,
      seed: 'the-seed',
      disconnects: [0, 0, 0, 0],
      afkTakeover: [false, false, false, false],
    };

    await recorder.gameEnded(withHuman, input);
    const finished = await games.findById(withHuman);
    expect(finished?.status).toBe('finished');
    expect(finished?.seed).toBe('the-seed');

    const stats = store.playerStats.get(user);
    expect(stats?.games).toBe(1);
    expect(stats?.hands).toBe(2);
    expect(stats?.wins).toBe(1);
    expect(stats?.tsumoWins).toBe(1);
    expect(stats?.riichiDeclared).toBe(1);
    expect(stats?.riichiWinRate).toBe(1);
    expect(stats?.yakuCounts['riichi']).toBe(1);
    // Only the human has stats; the three bots have no `userId` to hang them on.
    expect(store.playerStats.size).toBe(1);

    // Re-running the game end — which recovery may do — must not double-count anything.
    await recorder.gameEnded(withHuman, input);
    expect(store.playerStats.get(user)?.games).toBe(1);
  });

  it('logs a failed flush rather than letting it reach the table', async () => {
    const exploding = new GameRecorder(
      new MemoryGamesRepository(store),
      {
        append: () => Promise.reject(new Error('atlas is unreachable')),
        read: () => Promise.resolve([]),
        readLog: () => Promise.resolve({ events: [], actions: [] }),
        deleteForGame: () => Promise.resolve(0),
      },
      logger,
    );
    exploding.record(gameId, [discard(1)], []);
    // A lost flush costs the tail of a hand, which replay recovers. Freezing the table over it
    // would cost the whole game.
    await expect(exploding.flush(gameId)).resolves.toBeUndefined();
  });
});
