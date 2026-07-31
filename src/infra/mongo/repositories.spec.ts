/**
 * One contract, two implementations.
 *
 * Everything below runs against `memory-repositories.ts` and — when a `mongod` answers — against
 * the Mongoose adapter as well. A behaviour the two disagree about fails here rather than in
 * production, which is the whole justification for the in-memory store existing in `src/` at all:
 * the auth, table-actor and crash-recovery suites all run on it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { STANDARD_RULES } from '@contracts/actions.js';

import {
  MemoryBotProfilesRepository,
  MemoryGameEventsRepository,
  MemoryGamesRepository,
  MemoryRefreshTokensRepository,
  MemoryStatsRepository,
  MemoryStore,
  MemoryUsersRepository,
} from './memory-repositories.js';
import {
  MongoBotProfilesRepository,
  MongoGameEventsRepository,
  MongoGamesRepository,
  MongoRefreshTokensRepository,
  MongoStatsRepository,
  MongoUsersRepository,
} from './mongo-repositories.js';
import { newObjectId } from './object-id.js';
import { INDEXES } from './indexes.js';
import { DuplicateKeyError } from './repositories.js';
import type {
  BotProfilesRepository,
  GameEventsRepository,
  GamesRepository,
  RefreshTokensRepository,
  StatsRepository,
  UsersRepository,
} from './repositories.js';
import { openTestMongo } from './testkit.js';
import type { TestMongo } from './testkit.js';
import type { GameHandRecord, StatsDelta } from './records.js';

interface Suite {
  users: UsersRepository;
  refreshTokens: RefreshTokensRepository;
  games: GamesRepository;
  gameEvents: GameEventsRepository;
  stats: StatsRepository;
  botProfiles: BotProfilesRepository;
  /** `finalise()` is atomic here. False on a standalone `mongod`, which takes the fallback path. */
  transactional: boolean;
}

let mongo: TestMongo | null = null;

beforeAll(async () => {
  mongo = await openTestMongo('repos');
});

afterAll(async () => {
  await mongo?.close();
});

function newHand(index: number, overrides: Partial<GameHandRecord> = {}): GameHandRecord {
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
    ...overrides,
  };
}

function newDelta(userId: string, overrides: Partial<StatsDelta> = {}): StatsDelta {
  return {
    userId,
    length: 'hanchan',
    place: 1,
    netScore: 45,
    bust: false,
    hands: 8,
    wins: 3,
    dealIns: 1,
    tsumoWins: 1,
    riichiDeclared: 2,
    riichiWins: 1,
    handsWithCall: 4,
    tenpaiAtDraw: 2,
    drawsPlayed: 3,
    winPoints: 12_000,
    dealInPoints: 5_200,
    winTurns: 33,
    yakuCounts: { riichi: 2, tanyao: 1 },
    yakumanCount: 0,
    ...overrides,
  };
}

const IMPLEMENTATIONS: { name: string; build: () => Suite | null }[] = [
  {
    name: 'memory',
    build: () => {
      const store = new MemoryStore();
      return {
        users: new MemoryUsersRepository(store),
        refreshTokens: new MemoryRefreshTokensRepository(store),
        games: new MemoryGamesRepository(store),
        gameEvents: new MemoryGameEventsRepository(store),
        stats: new MemoryStatsRepository(store),
        botProfiles: new MemoryBotProfilesRepository(store),
        transactional: true,
      };
    },
  },
  {
    name: 'mongo',
    build: () => {
      if (mongo === null) return null;
      const { connection } = mongo;
      return {
        users: new MongoUsersRepository(connection),
        refreshTokens: new MongoRefreshTokensRepository(connection),
        games: new MongoGamesRepository(connection, { allowNonTransactionalFinalise: true }),
        gameEvents: new MongoGameEventsRepository(connection),
        stats: new MongoStatsRepository(connection),
        botProfiles: new MongoBotProfilesRepository(connection),
        transactional: mongo.transactional,
      };
    },
  },
];

for (const implementation of IMPLEMENTATIONS) {
  describe(`repositories (${implementation.name})`, () => {
    /**
     * The Mongo half needs its indexes before the first `create()`: a unique constraint that does
     * not exist yet stops nothing, and half of what this suite checks *is* the constraints.
     *
     * They are built from {@link INDEXES} rather than hand-listed, so the registry the migration
     * applies is the registry these tests run against — which is how the `email` index being
     * `sparse` instead of partial was caught at all.
     */
    let suite: Suite | null = null;

    beforeAll(async () => {
      suite = implementation.build();
      if (suite === null || mongo === null || implementation.name !== 'mongo') return;
      const db = mongo.connection.db!;
      for (const spec of INDEXES) {
        await db.collection(spec.collection).createIndex(spec.keys, {
          name: spec.name,
          ...(spec.options?.unique === true ? { unique: true } : {}),
          ...(spec.options?.sparse === true ? { sparse: true } : {}),
          ...(spec.options?.partialFilterExpression === undefined
            ? {}
            : { partialFilterExpression: spec.options.partialFilterExpression }),
          ...(spec.options?.expireAfterSeconds === undefined
            ? {}
            : { expireAfterSeconds: spec.options.expireAfterSeconds }),
        });
      }
    });

    const test = (name: string, body: (suite: Suite) => Promise<void>): void => {
      it(name, async (context) => {
        if (suite === null) {
          context.skip(`no mongod on ${process.env['MONGODB_TEST_URI'] ?? 'localhost:27017'}`);
          return;
        }
        await body(suite);
      });
    };

    // -----------------------------------------------------------------------
    // users
    // -----------------------------------------------------------------------

    test('creates a user and finds it three ways', async ({ users }) => {
      const created = await users.create({
        displayName: 'Sakura',
        email: 'sakura@example.com',
        passwordHash: 'hash',
        isGuest: false,
      });

      expect(created.id).toMatch(/^[0-9a-f]{24}$/);
      expect(created.displayNameLower).toBe('sakura');
      expect(created.tokenVersion).toBe(0);
      expect(created.status).toBe('active');
      expect(created.settings.locale).toBe('en');

      expect((await users.findById(created.id))?.displayName).toBe('Sakura');
      expect((await users.findByEmail('sakura@example.com'))?.id).toBe(created.id);
      // Case-folded: the unique index is on `displayNameLower`, so the lookup must be too.
      expect((await users.findByDisplayName('SAKURA'))?.id).toBe(created.id);
    });

    test('rejects a duplicate display name regardless of case', async ({ users }) => {
      await users.create({ displayName: 'Kaito', isGuest: true });
      await expect(users.create({ displayName: 'KAITO', isGuest: true })).rejects.toThrow(
        DuplicateKeyError,
      );
    });

    test('allows many guests with no email', async ({ users }) => {
      // The reason the email index is *partial* rather than sparse: a guest's email is present
      // and null, so a sparse index still indexes it and the second guest collides. See
      // `indexes.ts` — this test is what found it.
      await users.create({ displayName: 'Guest A', isGuest: true });
      await users.create({ displayName: 'Guest B', isGuest: true });
      expect(await users.findByEmail('nobody@example.com')).toBeNull();
    });

    test('upgrades a guest in place, preserving the id', async ({ users }) => {
      const guest = await users.create({ displayName: 'Guest-4821', isGuest: true });
      const upgraded = await users.update(guest.id, {
        displayName: 'Hinata',
        email: 'hinata@example.com',
        passwordHash: 'argon2id$...',
        isGuest: false,
      });
      // `docs/06-backend.md` §2: upgrade "converts the current guest into a registered account in
      // place, preserving `_id` and therefore all history".
      expect(upgraded.id).toBe(guest.id);
      expect(upgraded.isGuest).toBe(false);
      expect(upgraded.displayNameLower).toBe('hinata');
    });

    test('patches settings without blanking the rest', async ({ users }) => {
      const user = await users.create({ displayName: 'Settings User', isGuest: true });
      const updated = await users.update(user.id, { settings: { locale: 'ja' } });
      expect(updated.settings.locale).toBe('ja');
      expect(updated.settings.tileSet).toBe('traditional');
      expect(updated.settings.sound.sfx).toBeCloseTo(0.8);
    });

    test('bumps the token version and flags illegal actions', async ({ users }) => {
      const user = await users.create({ displayName: 'Flagged', isGuest: false });
      expect(await users.bumpTokenVersion(user.id)).toBe(1);
      expect(await users.bumpTokenVersion(user.id)).toBe(2);

      const at = new Date();
      await users.flagIllegalActions(user.id, at);
      await users.flagIllegalActions(user.id, at);
      const reloaded = await users.findById(user.id);
      expect(reloaded?.flags.illegalActionDisconnects).toBe(2);
      expect(reloaded?.flags.lastFlaggedAt?.getTime()).toBe(at.getTime());
    });

    test('anonymises rather than deletes', async ({ users }) => {
      const user = await users.create({
        displayName: 'Leaving',
        email: 'leaving@example.com',
        passwordHash: 'hash',
        isGuest: false,
      });
      expect(await users.anonymise(user.id, new Date())).toBe(true);

      const after = await users.findById(user.id);
      expect(after?.status).toBe('deleted');
      expect(after?.email).toBeNull();
      expect(after?.passwordHash).toBeNull();
      expect(after?.displayName).toContain('Deleted player');
      // The bump is what logs the account out everywhere the moment it is deleted.
      expect(after?.tokenVersion).toBe(1);
    });

    // -----------------------------------------------------------------------
    // refreshTokens
    // -----------------------------------------------------------------------

    test('revokes a whole rotation family', async ({ refreshTokens }) => {
      const userId = newObjectId();
      const familyId = newObjectId();
      const expiresAt = new Date(Date.now() + 60_000);
      const first = await refreshTokens.create({
        userId,
        familyId,
        tokenHash: `a${Date.now().toString(36)}`,
        expiresAt,
        userAgent: 'test',
      });
      await refreshTokens.create({
        userId,
        familyId,
        tokenHash: `b${Date.now().toString(36)}`,
        expiresAt,
        userAgent: 'test',
      });

      expect(await refreshTokens.revokeFamily(familyId, new Date())).toBe(2);
      expect((await refreshTokens.findByHash(first.tokenHash))?.revokedAt).not.toBeNull();
      // Revoking twice reports nothing new — the second call must not resurrect a count.
      expect(await refreshTokens.revokeFamily(familyId, new Date())).toBe(0);
    });

    test('purges expired tokens', async ({ refreshTokens }) => {
      const stale = `expired${Date.now().toString(36)}`;
      await refreshTokens.create({
        userId: newObjectId(),
        familyId: newObjectId(),
        tokenHash: stale,
        expiresAt: new Date(Date.now() - 1_000),
        userAgent: 'test',
      });
      expect(await refreshTokens.purgeExpired(new Date())).toBeGreaterThanOrEqual(1);
      expect(await refreshTokens.findByHash(stale)).toBeNull();
    });

    // -----------------------------------------------------------------------
    // games
    // -----------------------------------------------------------------------

    test('creates a game, appends hands and finalises once', async (suite) => {
      const { games, stats } = suite;
      const user = await suite.users.create({
        displayName: `P${Date.now().toString(36)}`,
        isGuest: false,
      });
      const game = await games.create({
        tableId: newObjectId(),
        config: STANDARD_RULES,
        length: 'hanchan',
        seedHash: 'a'.repeat(64),
        isPrivate: false,
        players: [
          {
            userId: user.id,
            displayName: 'P',
            avatarId: 'default',
            isBot: false,
            botLevel: null,
            startingScore: 25_000,
          },
          ...[2, 3, 4].map((index) => ({
            userId: null,
            displayName: `Bot ${String(index)}`,
            avatarId: 'bot-normal',
            isBot: true,
            botLevel: 'normal',
            startingScore: 25_000,
          })),
        ],
      });

      expect(game.status).toBe('in_progress');
      expect(game.seed).toBeNull();

      await games.appendHand(game.id, newHand(0));
      await games.appendHand(game.id, newHand(1, { result: 'tsumo' }));
      expect((await games.findById(game.id))?.hands).toHaveLength(2);

      const placements = [
        { seat: 0 as const, place: 1 as const, finalScore: 41_000, netScore: 26 },
        { seat: 1 as const, place: 2 as const, finalScore: 27_000, netScore: 2 },
        { seat: 2 as const, place: 3 as const, finalScore: 20_000, netScore: -15 },
        { seat: 3 as const, place: 4 as const, finalScore: 12_000, netScore: -33 },
      ];
      const finalisation = {
        gameId: game.id,
        seed: 'the-seed',
        placements,
        endedAt: new Date(),
        disconnects: [1, 0, 0, 0],
        afkTakeover: [false, false, false, false],
      };

      // Three of the four seats are bots, so `rated` is `null` — open decision 5's *"never toward
      // rating"*, applied where the decision is actually made rather than at the query.
      expect(await games.finalise(finalisation, [newDelta(user.id)], null)).toBe(true);
      // `ratingApplied` is the idempotency guard: re-running recovery cannot double-count a game.
      expect(await games.finalise(finalisation, [newDelta(user.id)], null)).toBe(false);

      const finished = await games.findById(game.id);
      expect(finished?.status).toBe('finished');
      expect(finished?.seed).toBe('the-seed');
      expect(finished?.players[0]?.placement).toBe(1);
      expect(finished?.players[0]?.disconnects).toBe(1);
      expect(finished?.durationMs).toBeGreaterThanOrEqual(0);

      const playerStats = await stats.findStats(user.id);
      expect(playerStats?.games).toBe(1);
      expect(playerStats?.placements).toEqual([1, 0, 0, 0]);
      expect(playerStats?.wins).toBe(3);
      expect(playerStats?.winRate).toBeCloseTo(3 / 8);
      // A game against bots leaves no rating row at all. Storing a defaulted one would put an
      // unrated player and a player rated 1500 in the same state, which the ladder cannot undo.
      expect(await stats.findRating(user.id)).toBeNull();
    });

    test('rates an all-human game inside the same transaction', async ({ games, stats, users }) => {
      const seats = await Promise.all(
        [0, 1, 2, 3].map((seat) =>
          users.create({ displayName: `Rated ${String(seat)}`, isGuest: false }),
        ),
      );
      const game = await games.create({
        tableId: newObjectId(),
        config: STANDARD_RULES,
        length: 'hanchan',
        seedHash: 'c'.repeat(64),
        isPrivate: false,
        players: seats.map((user) => ({
          userId: user.id,
          displayName: user.displayName,
          avatarId: 'default',
          isBot: false,
          botLevel: null,
          startingScore: 25_000,
        })),
      });
      await games.appendHand(game.id, newHand(0));

      const placements = [
        { seat: 0 as const, place: 1 as const, finalScore: 41_000, netScore: 26 },
        { seat: 1 as const, place: 2 as const, finalScore: 27_000, netScore: 2 },
        { seat: 2 as const, place: 3 as const, finalScore: 20_000, netScore: -15 },
        { seat: 3 as const, place: 4 as const, finalScore: 12_000, netScore: -33 },
      ];
      const applied = await games.finalise(
        {
          gameId: game.id,
          seed: 'rated-seed',
          placements,
          endedAt: new Date(),
          disconnects: [0, 0, 0, 0],
          afkTakeover: [false, false, false, false],
        },
        seats.map((user) => newDelta(user.id)),
        seats.map((user, seat) => ({
          userId: user.id,
          place: placements[seat]!.place,
          netScore: placements[seat]!.netScore,
        })),
      );
      expect(applied).toBe(true);

      const ratings = await Promise.all(seats.map((user) => stats.findRating(user.id)));
      for (const rating of ratings) {
        expect(rating?.gamesRated).toBe(1);
        // Every player starts at RD 350, which Glicko-2 shrinks on the first real result.
        expect(rating?.rd).toBeLessThan(350);
      }
      expect(ratings[0]!.rating).toBeGreaterThan(1500);
      expect(ratings[3]!.rating).toBeLessThan(1500);
      // A level field is zero-sum *in total*. Not pairwise: the margin term is a `tanh` of the
      // score gap, and 1st is further from 4th than it is from 2nd, so the individual moves differ.
      const drift = ratings.reduce((sum, rating) => sum + (rating!.rating - 1500), 0);
      expect(drift).toBeCloseTo(0, 6);
    });

    test('finds only recent in-progress games for recovery', async ({ games }) => {
      const live = await games.create({
        tableId: newObjectId(),
        config: STANDARD_RULES,
        length: 'tonpuusen',
        seedHash: 'b'.repeat(64),
        isPrivate: false,
        players: [0, 1, 2, 3].map((seat) => ({
          userId: null,
          displayName: `Bot ${String(seat)}`,
          avatarId: 'bot-normal',
          isBot: true,
          botLevel: 'normal',
          startingScore: 25_000,
        })),
      });

      const recoverable = await games.findRecoverable(new Date(Date.now() - 24 * 3_600_000));
      expect(recoverable.map((game) => game.id)).toContain(live.id);

      // A window that starts in the future excludes everything — the "older than 24 h" case.
      expect(await games.findRecoverable(new Date(Date.now() + 60_000))).toHaveLength(0);

      await games.markAbandoned(live.id, new Date());
      expect((await games.findById(live.id))?.status).toBe('abandoned');
      const after = await games.findRecoverable(new Date(Date.now() - 24 * 3_600_000));
      expect(after.map((game) => game.id)).not.toContain(live.id);
    });

    // -----------------------------------------------------------------------
    // gameEvents
    // -----------------------------------------------------------------------

    test('buckets the event log and reads it back in order', async ({ gameEvents }) => {
      const gameId = newObjectId();
      const bucketSize = 4;

      for (let batch = 0; batch < 3; batch++) {
        await gameEvents.append(
          {
            gameId,
            events: [0, 1, 2].map((offset) => ({
              seq: batch * 3 + offset + 1,
              event: {
                t: 'discard',
                seat: (offset % 4) as 0 | 1 | 2 | 3,
                tile: '1m',
                tsumogiri: false,
                riichi: false,
              } as const,
            })),
            actions: [{ seat: 0, action: { type: 'draw' } }],
          },
          bucketSize,
        );
      }

      const buckets = await gameEvents.read(gameId);
      expect(buckets.map((bucket) => bucket.count)).toEqual([4, 4, 1]);
      expect(buckets.map((bucket) => bucket.bucket)).toEqual([0, 1, 2]);
      expect(buckets[0]?.seqFrom).toBe(1);
      expect(buckets[1]?.seqTo).toBe(8);

      const log = await gameEvents.readLog(gameId);
      expect(log.events.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(log.actions).toHaveLength(3);
    });

    test('accepts an actions-only flush', async ({ gameEvents }) => {
      // Mid-hand flushes carry actions with no event of their own — a `pass` that closes no window
      // produces none. The tail bucket has to take them without opening a new one.
      const gameId = newObjectId();
      await gameEvents.append(
        {
          gameId,
          events: [
            { seq: 1, event: { t: 'hand-end', nextDealer: 1, nextHonba: 0, riichiSticks: 0 } },
          ],
          actions: [],
        },
        200,
      );
      await gameEvents.append(
        { gameId, events: [], actions: [{ seat: 2, action: { type: 'pass' } }] },
        200,
      );

      const buckets = await gameEvents.read(gameId);
      expect(buckets).toHaveLength(1);
      expect(buckets[0]?.actions).toEqual([{ seat: 2, action: { type: 'pass' } }]);
    });

    // -----------------------------------------------------------------------
    // botProfiles
    // -----------------------------------------------------------------------

    test('seeds bot profiles without overwriting operator params', async ({ botProfiles }) => {
      await botProfiles.seed([
        {
          key: 'baseline_v1_normal',
          displayName: 'Bot (Normal)',
          level: 'normal',
          policy: 'baseline_v1',
          params: {},
          enabled: true,
        },
      ]);
      // An operator retunes a knob…
      await botProfiles.seed([
        {
          key: 'baseline_v1_normal',
          displayName: 'Bot (Normal)',
          level: 'normal',
          policy: 'baseline_v1',
          params: { foldThreshold: 3 },
          enabled: true,
        },
      ]);

      const seeded = (await botProfiles.listEnabled()).find(
        (profile) => profile.key === 'baseline_v1_normal',
      );
      // …and a deploy does not undo it. `params` is `$setOnInsert` only.
      expect(seeded?.params).toEqual({});
      expect(seeded?.displayName).toBe('Bot (Normal)');
    });
  });
}
