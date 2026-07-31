/**
 * The cold path, and the check that keeps the hot one honest.
 *
 * The interesting test here is `notices a counter that has drifted`: it corrupts a stored document
 * by hand and asserts the check names the field. That is the failure mode `docs/09-database.md`
 * built two paths to catch — *"incremental counters drift, and without a recompute path the only
 * fix for a stats bug is to abandon the data"* — and a check that only ever ran against correct
 * data would prove nothing about it.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { STANDARD_RULES } from '@contracts/actions.js';
import type { Placement } from '@contracts/actions.js';
import { loadConfig } from '@infra/config/app-config.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import {
  MemoryGamesRepository,
  MemoryStatsRepository,
  MemoryStore,
  MemoryUsersRepository,
} from '@infra/mongo/memory-repositories.js';
import { newObjectId } from '@infra/mongo/object-id.js';
import { deriveStatsDeltas } from '@infra/mongo/player-stats.js';
import type { GameHandRecord, UserRecord } from '@infra/mongo/records.js';

import { StatsRecomputeService } from './stats-recompute.service.js';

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

const config = loadConfig({
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:1/x',
  MONGODB_DB: 'x',
  JWT_ACCESS_SECRET: 'a'.repeat(40),
  JWT_REFRESH_SECRET: 'b'.repeat(40),
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
  LOG_LEVEL: 'silent',
});

const PLACEMENTS: Placement[] = [
  { seat: 0, place: 1, finalScore: 41_000, netScore: 26 },
  { seat: 1, place: 2, finalScore: 27_000, netScore: 2 },
  { seat: 2, place: 3, finalScore: 20_000, netScore: -15 },
  { seat: 3, place: 4, finalScore: 12_000, netScore: -33 },
];

function hand(index: number, overrides: Partial<GameHandRecord> = {}): GameHandRecord {
  return {
    index,
    round: 0,
    kyoku: index + 1,
    honba: 0,
    dealer: 0,
    result: 'ron',
    winners: [
      {
        seat: 0,
        from: 2,
        han: 4,
        fu: 30,
        points: 7700,
        yaku: [
          { id: 'riichi', han: 1 },
          { id: 'tanyao', han: 1 },
        ],
        yakuman: [],
        dora: 2,
        uraDora: 0,
        redDora: 0,
        limitName: null,
      },
    ],
    scoreDeltas: [7700, 0, -7700, 0],
    scoresAfter: [32_700, 25_000, 17_300, 25_000],
    turns: 9,
    riichi: [0, 1],
    called: [2],
    ...overrides,
  };
}

describe('StatsRecomputeService', () => {
  let store: MemoryStore;
  let games: MemoryGamesRepository;
  let stats: MemoryStatsRepository;
  let users: MemoryUsersRepository;
  let service: StatsRecomputeService;
  let user: UserRecord;

  beforeEach(async () => {
    store = new MemoryStore();
    games = new MemoryGamesRepository(store);
    stats = new MemoryStatsRepository(store);
    users = new MemoryUsersRepository(store);
    service = new StatsRecomputeService(games, stats, config, logger);
    user = await users.create({ displayName: 'Subject', isGuest: false });
  });

  /** Play `count` games through the same path production takes, so the stored stats are real. */
  async function playGames(count: number, handsPerGame = 3): Promise<void> {
    for (let index = 0; index < count; index++) {
      const game = await games.create({
        tableId: newObjectId(),
        config: STANDARD_RULES,
        length: 'hanchan',
        seedHash: 'a'.repeat(64),
        isPrivate: false,
        players: [
          {
            userId: user.id,
            displayName: user.displayName,
            avatarId: 'default',
            isBot: false,
            botLevel: null,
            startingScore: 25_000,
          },
          ...[1, 2, 3].map((seat) => ({
            userId: null,
            displayName: `Bot ${String(seat)}`,
            avatarId: 'bot-normal',
            isBot: true,
            botLevel: 'normal',
            startingScore: 25_000,
          })),
        ],
      });
      store.games.get(game.id)!.startedAt = new Date(2026, 0, 1 + index);
      for (let handIndex = 0; handIndex < handsPerGame; handIndex++) {
        await games.appendHand(game.id, hand(handIndex));
      }
      const stored = (await games.findById(game.id))!;
      await games.finalise(
        {
          gameId: game.id,
          seed: `seed-${String(index)}`,
          placements: PLACEMENTS,
          endedAt: new Date(2026, 0, 1 + index, 1),
          disconnects: [0, 0, 0, 0],
          afkTakeover: [false, false, false, false],
        },
        deriveStatsDeltas({
          length: stored.length,
          hands: stored.hands,
          placements: PLACEMENTS,
          userIds: stored.players.map((player) => player.userId),
        }),
        null,
      );
    }
  }

  it('rebuilds exactly what the incremental path stored', async () => {
    await playGames(4);
    const stored = (await stats.findStats(user.id))!;

    const check = await service.checkUser(user.id);
    expect(check.divergences).toEqual([]);

    const rebuilt = await service.recomputeUser(user.id);
    expect(rebuilt.games).toBe(stored.games);
    expect(rebuilt.hands).toBe(stored.hands);
    expect(rebuilt.wins).toBe(stored.wins);
    expect(rebuilt.dealIns).toBe(stored.dealIns);
    expect(rebuilt.placements).toEqual(stored.placements);
    expect(rebuilt.winRate).toBeCloseTo(stored.winRate, 12);
    expect(rebuilt.avgWinPoints).toBeCloseTo(stored.avgWinPoints, 9);
    expect(rebuilt.yakuCounts).toEqual(stored.yakuCounts);
  });

  it('notices a counter that has drifted, and names the field', async () => {
    await playGames(2);
    const corrupt = store.playerStats.get(user.id)!;
    corrupt.wins += 3;
    corrupt.yakuCounts['tanyao'] = 99;

    const check = await service.checkUser(user.id);
    const fields = check.divergences.map((divergence) => divergence.field);
    expect(fields).toContain('wins');
    expect(fields).toContain('yakuCounts.tanyao');
    expect(check.divergences.find((entry) => entry.field === 'wins')).toMatchObject({
      stored: corrupt.wins,
      recomputed: corrupt.wins - 3,
    });
  });

  it('reports a missing document as a divergence only when there were games to count', async () => {
    const stranger = await users.create({ displayName: 'Stranger', isGuest: true });
    expect((await service.checkUser(stranger.id)).divergences).toEqual([]);

    await playGames(1);
    store.playerStats.delete(user.id);
    expect((await service.checkUser(user.id)).divergences).toMatchObject([{ field: 'games' }]);
  });

  it('counts finished games only', async () => {
    await playGames(2);
    // An abandoned game the incremental path never saw. A recompute that read it would invent a
    // divergence every night for a game nobody finished.
    const abandoned = await games.create({
      tableId: newObjectId(),
      config: STANDARD_RULES,
      length: 'hanchan',
      seedHash: 'b'.repeat(64),
      isPrivate: false,
      players: [
        {
          userId: user.id,
          displayName: user.displayName,
          avatarId: 'default',
          isBot: false,
          botLevel: null,
          startingScore: 25_000,
        },
        ...[1, 2, 3].map((seat) => ({
          userId: null,
          displayName: `Bot ${String(seat)}`,
          avatarId: 'bot-normal',
          isBot: true,
          botLevel: 'normal',
          startingScore: 25_000,
        })),
      ],
    });
    await games.appendHand(abandoned.id, hand(0));
    await games.markAbandoned(abandoned.id, new Date());

    expect((await service.checkUser(user.id)).divergences).toEqual([]);
    expect((await service.recomputeUser(user.id)).games).toBe(2);
  });

  it('reads across pages rather than stopping at the first', async () => {
    // More games than one page holds, so the loop's cursor is exercised.
    await playGames(3, 1);
    const rebuilt = await service.recomputeUser(user.id);
    expect(rebuilt.games).toBe(3);
    expect(rebuilt.hands).toBe(3);
  });

  it('checks a sample and walks the collection between runs', async () => {
    await playGames(1);
    const others = await Promise.all(
      [1, 2].map((index) => users.create({ displayName: `Other ${String(index)}`, isGuest: true })),
    );
    for (const other of others) {
      await stats.replaceStats({
        ...(await stats.findStats(user.id))!,
        userId: other.id,
        games: 0,
        hands: 0,
        wins: 0,
        dealIns: 0,
        placements: [0, 0, 0, 0],
        yakuCounts: {},
      });
    }

    const results = await service.runCheck();
    expect(results).toHaveLength(3);
    expect(results.map((result) => result.userId).sort()).toEqual(
      [user.id, ...others.map((other) => other.id)].sort(),
    );
  });

  it('leaves the stored document alone when it only checks', async () => {
    await playGames(1);
    const before = { ...store.playerStats.get(user.id)! };
    await service.checkUser(user.id);
    expect(store.playerStats.get(user.id)).toEqual(before);
  });
});
