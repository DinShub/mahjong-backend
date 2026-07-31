/**
 * The M5 read surface.
 *
 * The load-bearing test in here is `refuses a game that is not finished` — `docs/09-database.md`
 * calls for it in bold (*"there is an explicit test for that"*) because the failure it guards
 * against is invisible: a replay endpoint that served a live game would work perfectly, and hand
 * every player at the table their opponents' hands.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { STANDARD_RULES } from '@contracts/actions.js';
import type { GameEvent, Placement } from '@contracts/actions.js';
import {
  MemoryGameEventsRepository,
  MemoryGamesRepository,
  MemoryStatsRepository,
  MemoryStore,
  MemoryUsersRepository,
} from '@infra/mongo/memory-repositories.js';
import { newObjectId } from '@infra/mongo/object-id.js';
import { deriveStatsDeltas } from '@infra/mongo/player-stats.js';
import { ratedPlayers } from '@infra/mongo/rating.js';
import type { GameHandRecord, GameRecord, UserRecord } from '@infra/mongo/records.js';

import { StatsError, StatsService } from './stats.service.js';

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
    dealer: (index % 4) as 0 | 1 | 2 | 3,
    result: 'tsumo',
    winners: [
      {
        seat: 0,
        from: 0,
        han: 3,
        fu: 30,
        points: 3900,
        yaku: [
          { id: 'riichi', han: 1 },
          { id: 'menzen_tsumo', han: 1 },
        ],
        yakuman: [],
        dora: 1,
        uraDora: 0,
        redDora: 0,
        limitName: null,
      },
    ],
    scoreDeltas: [3900, -1300, -1300, -1300],
    scoresAfter: [28_900, 23_700, 23_700, 23_700],
    turns: 11,
    riichi: [0],
    called: [1],
    ...overrides,
  };
}

function handStart(index: number): GameEvent {
  return {
    t: 'hand-start',
    handIndex: index,
    round: 0,
    kyoku: index + 1,
    honba: 0,
    riichiSticks: 0,
    dealer: (index % 4) as 0 | 1 | 2 | 3,
    scores: [25_000, 25_000, 25_000, 25_000],
    hands: [['1m'], ['2m'], ['3m'], ['4m']],
    doraIndicator: '5m',
  };
}

const discard: GameEvent = {
  t: 'discard',
  seat: 0,
  tile: '1m',
  tsumogiri: false,
  riichi: false,
};

describe('StatsService', () => {
  let store: MemoryStore;
  let service: StatsService;
  let users: MemoryUsersRepository;
  let games: MemoryGamesRepository;
  let gameEvents: MemoryGameEventsRepository;
  let user: UserRecord;

  beforeEach(async () => {
    store = new MemoryStore();
    users = new MemoryUsersRepository(store);
    games = new MemoryGamesRepository(store);
    gameEvents = new MemoryGameEventsRepository(store);
    service = new StatsService(users, games, gameEvents, new MemoryStatsRepository(store));
    user = await users.create({ displayName: 'Subject', isGuest: false });
  });

  async function newGame(overrides: { isPrivate?: boolean } = {}): Promise<GameRecord> {
    return games.create({
      tableId: newObjectId(),
      config: STANDARD_RULES,
      length: 'hanchan',
      seedHash: 'a'.repeat(64),
      isPrivate: overrides.isPrivate ?? false,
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
  }

  async function finish(game: GameRecord, hands = 2): Promise<void> {
    for (let index = 0; index < hands; index++) await games.appendHand(game.id, hand(index));
    const stored = (await games.findById(game.id))!;
    await games.finalise(
      {
        gameId: game.id,
        seed: 'the-seed',
        placements: PLACEMENTS,
        endedAt: new Date(),
        disconnects: [0, 0, 0, 0],
        afkTakeover: [false, false, false, false],
      },
      deriveStatsDeltas({
        length: stored.length,
        hands: stored.hands,
        placements: PLACEMENTS,
        userIds: stored.players.map((player) => player.userId),
      }),
      ratedPlayers({
        length: stored.length,
        placements: PLACEMENTS,
        userIds: stored.players.map((player) => player.userId),
      }),
    );
  }

  describe('profile', () => {
    it('serves a zeroed document for a player with no games', async () => {
      const profile = await service.profile(user.id);
      expect(profile.displayName).toBe('Subject');
      expect(profile.stats.games).toBe(0);
      expect(profile.stats.placements).toEqual([0, 0, 0, 0]);
      expect(profile.stats.winRate).toBe(0);
    });

    it('serves the stored aggregates once a game has finished', async () => {
      await finish(await newGame());
      const profile = await service.profile(user.id);
      expect(profile.stats.games).toBe(1);
      expect(profile.stats.placements).toEqual([1, 0, 0, 0]);
      expect(profile.stats.wins).toBe(2);
      expect(profile.stats.riichiDeclared).toBe(2);
      expect(profile.stats.yakuCounts['riichi']).toBe(2);
    });

    it('exposes no private field', async () => {
      await finish(await newGame());
      const serialised = JSON.stringify(await service.profile(user.id));
      for (const forbidden of ['email', 'passwordHash', 'tokenVersion', 'rating', 'lastSeenAt']) {
        expect(serialised).not.toContain(forbidden);
      }
    });

    it('404s an unknown user and a deleted one', async () => {
      await expect(service.profile(newObjectId())).rejects.toBeInstanceOf(StatsError);
      await users.anonymise(user.id, new Date());
      await expect(service.profile(user.id)).rejects.toMatchObject({ failure: 'not-found' });
    });
  });

  describe('history', () => {
    it('pages newest first and hands back a usable cursor', async () => {
      const created: GameRecord[] = [];
      for (let index = 0; index < 5; index++) {
        const game = await newGame();
        // The memory store sorts on `startedAt`, so distinct timestamps make the order definite.
        store.games.get(game.id)!.startedAt = new Date(2026, 0, 1 + index);
        created.push(game);
      }

      const first = await service.history(user.id, 2);
      expect(first.total).toBe(5);
      expect(first.games).toHaveLength(2);
      expect(first.games[0]!.gameId).toBe(created[4]!.id);
      expect(first.nextCursor).toBe(created[3]!.id);

      const second = await service.history(user.id, 2, first.nextCursor!);
      expect(second.games.map((game) => game.gameId)).toEqual([created[2]!.id, created[1]!.id]);

      const last = await service.history(user.id, 2, second.nextCursor!);
      expect(last.games).toHaveLength(1);
      expect(last.nextCursor).toBeNull();
    });

    it('reports the subject’s seat and withholds the seed until the game ends', async () => {
      const game = await newGame();
      const live = (await service.history(user.id, 10)).games[0]!;
      expect(live.seat).toBe(0);
      expect(live.status).toBe('in_progress');
      expect(live.seed).toBeNull();
      expect(live.seedHash).toBe('a'.repeat(64));

      await finish(game);
      const finished = (await service.history(user.id, 10)).games[0]!;
      expect(finished.seed).toBe('the-seed');
      expect(finished.players[0]!.placement).toBe(1);
      expect(finished.players[3]!.netScore).toBe(-33);
    });

    it('is empty for a user who has played nothing', async () => {
      const other = await users.create({ displayName: 'Nobody', isGuest: true });
      expect(await service.history(other.id, 10)).toEqual({
        games: [],
        nextCursor: null,
        total: 0,
      });
    });
  });

  describe('replay', () => {
    /**
     * The rule `docs/09-database.md` sets in bold. Both halves are asserted: that the refusal
     * happens, and that the response carries none of the hidden information the log holds.
     */
    it('refuses a game that is not finished', async () => {
      const game = await newGame();
      await gameEvents.append(
        { gameId: game.id, events: [{ seq: 0, event: handStart(0) }], actions: [] },
        200,
      );

      await expect(service.replay(game.id)).rejects.toMatchObject({
        failure: 'game-not-finished',
      });

      // And the refusal is not a formatting accident: the log really does hold every hand.
      const stored = await gameEvents.readLog(game.id);
      expect(JSON.stringify(stored.events)).toContain('"2m"');
    });

    it('refuses an abandoned game too', async () => {
      const game = await newGame();
      await games.markAbandoned(game.id, new Date());
      await expect(service.replay(game.id)).rejects.toMatchObject({
        failure: 'game-not-finished',
      });
    });

    it('404s a game that does not exist', async () => {
      await expect(service.replay(newObjectId())).rejects.toMatchObject({ failure: 'not-found' });
    });

    it('serves the whole log, the seed and a hand index once the game is finished', async () => {
      const game = await newGame();
      await gameEvents.append(
        {
          gameId: game.id,
          events: [
            { seq: 0, event: handStart(0) },
            { seq: 1, event: discard },
            { seq: 2, event: handStart(1) },
            { seq: 3, event: discard },
            { seq: 4, event: discard },
          ],
          actions: [],
        },
        200,
      );
      await finish(game);

      const log = await service.replay(game.id);
      expect(log.seed).toBe('the-seed');
      expect(log.seedHash).toBe('a'.repeat(64));
      expect(log.events).toHaveLength(5);
      // Unredacted on purpose — the game is over, and the seat switcher redacts on the client.
      expect(log.events[0]).toMatchObject({
        t: 'hand-start',
        hands: [['1m'], ['2m'], ['3m'], ['4m']],
      });
      expect(log.placements.map((placement) => placement.place)).toEqual([1, 2, 3, 4]);

      expect(log.hands).toHaveLength(2);
      expect(log.hands[0]).toMatchObject({ index: 0, startEvent: 0, endEvent: 2, result: 'tsumo' });
      expect(log.hands[1]).toMatchObject({ index: 1, startEvent: 2, endEvent: 5 });
      expect(log.hands[0]!.winners[0]).toMatchObject({ seat: 0, han: 3, points: 3900 });
      expect(log.hands[0]!.winners[0]!.yaku).toEqual(['riichi', 'menzen_tsumo']);
    });

    it('indexes only the hands the log actually contains', async () => {
      const game = await newGame();
      // Two summarised hands, one of which never made it into the log — the truncation a crash
      // mid-flush produces. The index must describe what a client can fold, not what was played.
      await gameEvents.append(
        { gameId: game.id, events: [{ seq: 0, event: handStart(0) }], actions: [] },
        200,
      );
      await finish(game);

      const log = await service.replay(game.id);
      expect(log.hands).toHaveLength(1);
      expect(log.hands[0]).toMatchObject({ startEvent: 0, endEvent: 1 });
    });
  });
});
