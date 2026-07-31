/**
 * The repositories, backed by `Map`s.
 *
 * Spec: `docs/06-backend.md` §6 — *"Unit | … services with mocked repos"*.
 *
 * This is a second implementation of `repositories.ts`, not a mock: `repositories.spec.ts`
 * runs one suite against this and against the Mongoose adapter, so behaviour they disagree about
 * fails the build rather than surfacing as "works in tests, not in production". Two things follow.
 *
 * 1. **Unique indexes are enforced here too.** A duplicate display name throws `DuplicateKeyError`
 *    from the `Map` store exactly as it does from Mongo's `E11000`, so the auth service's conflict
 *    handling is exercised without a database.
 * 2. **Records are cloned in and out.** A caller that mutates what it was handed must not reach
 *    into the store — over the wire it could not, and a test that only passes because of shared
 *    references is a test of nothing.
 *
 * A whole crash-recovery E2E runs on this: boot an app, play into a hand, drop the app, boot
 * another against the same {@link MemoryStore}, and the second one recovers. That is the same code
 * path production takes, minus the network hop to Atlas.
 */

import {
  DuplicateKeyError,
  type BotProfilesRepository,
  type GameEventsRepository,
  type GamesRepository,
  type RefreshTokensRepository,
  type StatsRepository,
  type UserPatch,
  type UsersRepository,
} from './repositories.js';
import { newObjectId } from './object-id.js';
import { applyStatsDelta } from './player-stats.js';
import { rateGame, startingGlicko } from './rating.js';
import type { Glicko, RatedPlayer } from './rating.js';
import { DEFAULT_USER_SETTINGS } from './records.js';
import type {
  BotProfileRecord,
  EventAppend,
  GameEventBucketRecord,
  GameFinalisation,
  GameHandRecord,
  GameRecord,
  LoggedAction,
  NewGame,
  NewRefreshToken,
  NewUser,
  PlayerStatsRecord,
  RatingRecord,
  RefreshTokenRecord,
  StatsDelta,
  UserRecord,
} from './records.js';

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Run a synchronous body and hand back its outcome as a promise — **including** its failures.
 *
 * A repository backed by a network never throws at the call site; it returns a promise that
 * rejects. A repository backed by a `Map` naturally does the opposite, and a caller written
 * against one then breaks against the other. The contract test caught exactly that: `await
 * expect(create(…)).rejects` passed for Mongo and failed for the `Map`. Every method here that can
 * fail goes through this.
 */
function attempt<T>(body: () => T): Promise<T> {
  try {
    return Promise.resolve(body());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * One "database". Repositories are views onto it, so `finalise()` can move a game and its players'
 * stats together the way the transaction does.
 */
export class MemoryStore {
  readonly users = new Map<string, UserRecord>();
  readonly refreshTokens = new Map<string, RefreshTokenRecord>();
  readonly games = new Map<string, GameRecord>();
  readonly gameEvents = new Map<string, GameEventBucketRecord[]>();
  readonly playerStats = new Map<string, PlayerStatsRecord>();
  readonly ratings = new Map<string, RatingRecord>();
  readonly botProfiles = new Map<string, BotProfileRecord>();

  clear(): void {
    this.users.clear();
    this.refreshTokens.clear();
    this.games.clear();
    this.gameEvents.clear();
    this.playerStats.clear();
    this.ratings.clear();
    this.botProfiles.clear();
  }
}

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

export class MemoryUsersRepository implements UsersRepository {
  constructor(private readonly store: MemoryStore) {}

  create(user: NewUser): Promise<UserRecord> {
    return attempt(() => this.createSync(user));
  }

  private createSync(user: NewUser): UserRecord {
    const displayNameLower = user.displayName.toLowerCase();
    for (const existing of this.store.users.values()) {
      if (existing.displayNameLower === displayNameLower)
        throw new DuplicateKeyError('displayName');
      if (user.email != null && existing.email === user.email) throw new DuplicateKeyError('email');
    }
    const now = new Date();
    const record: UserRecord = {
      id: newObjectId(),
      displayName: user.displayName,
      displayNameLower,
      email: user.email ?? null,
      passwordHash: user.passwordHash ?? null,
      isGuest: user.isGuest,
      avatarId: user.avatarId ?? 'default',
      settings: clone(DEFAULT_USER_SETTINGS),
      tokenVersion: 0,
      status: 'active',
      flags: { illegalActionDisconnects: 0, lastFlaggedAt: null },
      createdAt: now,
      lastSeenAt: now,
    };
    this.store.users.set(record.id, record);
    return clone(record);
  }

  findById(id: string): Promise<UserRecord | null> {
    const found = this.store.users.get(id);
    return Promise.resolve(found === undefined ? null : clone(found));
  }

  findByEmail(email: string): Promise<UserRecord | null> {
    for (const user of this.store.users.values()) {
      if (user.email === email) return Promise.resolve(clone(user));
    }
    return Promise.resolve(null);
  }

  findByDisplayName(displayName: string): Promise<UserRecord | null> {
    const lower = displayName.toLowerCase();
    for (const user of this.store.users.values()) {
      if (user.displayNameLower === lower) return Promise.resolve(clone(user));
    }
    return Promise.resolve(null);
  }

  update(id: string, patch: UserPatch): Promise<UserRecord> {
    return attempt(() => this.updateSync(id, patch));
  }

  private updateSync(id: string, patch: UserPatch): UserRecord {
    const user = this.require(id);
    if (patch.displayName !== undefined) {
      const lower = patch.displayName.toLowerCase();
      for (const other of this.store.users.values()) {
        if (other.id !== id && other.displayNameLower === lower) {
          throw new DuplicateKeyError('displayName');
        }
      }
      user.displayName = patch.displayName;
      user.displayNameLower = lower;
    }
    if (patch.email !== undefined) {
      for (const other of this.store.users.values()) {
        if (other.id !== id && patch.email != null && other.email === patch.email) {
          throw new DuplicateKeyError('email');
        }
      }
      user.email = patch.email;
    }
    if (patch.passwordHash !== undefined) user.passwordHash = patch.passwordHash;
    if (patch.isGuest !== undefined) user.isGuest = patch.isGuest;
    if (patch.avatarId !== undefined) user.avatarId = patch.avatarId;
    if (patch.status !== undefined) user.status = patch.status;
    if (patch.lastSeenAt !== undefined) user.lastSeenAt = patch.lastSeenAt;
    if (patch.settings !== undefined) user.settings = { ...user.settings, ...patch.settings };
    return clone(user);
  }

  bumpTokenVersion(id: string): Promise<number> {
    return attempt(() => {
      const user = this.require(id);
      user.tokenVersion += 1;
      return user.tokenVersion;
    });
  }

  touchLastSeen(id: string, at: Date): Promise<void> {
    const user = this.store.users.get(id);
    if (user !== undefined) user.lastSeenAt = at;
    return Promise.resolve();
  }

  flagIllegalActions(id: string, at: Date): Promise<void> {
    const user = this.store.users.get(id);
    if (user !== undefined) {
      user.flags.illegalActionDisconnects += 1;
      user.flags.lastFlaggedAt = at;
    }
    return Promise.resolve();
  }

  findReapableGuests(before: Date, minGames: number, limit: number): Promise<UserRecord[]> {
    const out: UserRecord[] = [];
    for (const user of this.store.users.values()) {
      if (!user.isGuest || user.status === 'deleted') continue;
      if (user.lastSeenAt.getTime() >= before.getTime()) continue;
      const games = this.store.playerStats.get(user.id)?.games ?? 0;
      if (games >= minGames) continue;
      out.push(clone(user));
      if (out.length >= limit) break;
    }
    return Promise.resolve(out);
  }

  anonymise(id: string, at: Date): Promise<boolean> {
    const user = this.store.users.get(id);
    if (user === undefined) return Promise.resolve(false);
    // The display name must stay unique, so it carries the id — the games keep the *denormalised*
    // name at time of play, which is what `docs/09-database.md` relies on for deletion.
    user.displayName = `Deleted player ${id.slice(-6)}`;
    user.displayNameLower = user.displayName.toLowerCase();
    user.email = null;
    user.passwordHash = null;
    user.status = 'deleted';
    user.tokenVersion += 1;
    user.lastSeenAt = at;
    return Promise.resolve(true);
  }

  deleteById(id: string): Promise<boolean> {
    return Promise.resolve(this.store.users.delete(id));
  }

  private require(id: string): UserRecord {
    const user = this.store.users.get(id);
    if (user === undefined) throw new Error(`No such user: ${id}`);
    return user;
  }
}

// ---------------------------------------------------------------------------
// refreshTokens
// ---------------------------------------------------------------------------

export class MemoryRefreshTokensRepository implements RefreshTokensRepository {
  constructor(private readonly store: MemoryStore) {}

  create(token: NewRefreshToken): Promise<RefreshTokenRecord> {
    return attempt(() => this.createSync(token));
  }

  private createSync(token: NewRefreshToken): RefreshTokenRecord {
    for (const existing of this.store.refreshTokens.values()) {
      if (existing.tokenHash === token.tokenHash) throw new DuplicateKeyError('tokenHash');
    }
    const record: RefreshTokenRecord = {
      id: newObjectId(),
      userId: token.userId,
      tokenHash: token.tokenHash,
      familyId: token.familyId,
      expiresAt: token.expiresAt,
      revokedAt: null,
      userAgent: token.userAgent,
      createdAt: new Date(),
    };
    this.store.refreshTokens.set(record.id, record);
    return clone(record);
  }

  findByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    for (const token of this.store.refreshTokens.values()) {
      if (token.tokenHash === tokenHash) return Promise.resolve(clone(token));
    }
    return Promise.resolve(null);
  }

  revoke(id: string, at: Date): Promise<void> {
    const token = this.store.refreshTokens.get(id);
    if (token !== undefined && token.revokedAt === null) token.revokedAt = at;
    return Promise.resolve();
  }

  revokeFamily(familyId: string, at: Date): Promise<number> {
    let count = 0;
    for (const token of this.store.refreshTokens.values()) {
      if (token.familyId === familyId && token.revokedAt === null) {
        token.revokedAt = at;
        count++;
      }
    }
    return Promise.resolve(count);
  }

  revokeAllForUser(userId: string, at: Date): Promise<number> {
    let count = 0;
    for (const token of this.store.refreshTokens.values()) {
      if (token.userId === userId && token.revokedAt === null) {
        token.revokedAt = at;
        count++;
      }
    }
    return Promise.resolve(count);
  }

  purgeExpired(now: Date): Promise<number> {
    let count = 0;
    for (const [id, token] of this.store.refreshTokens) {
      if (token.expiresAt.getTime() <= now.getTime()) {
        this.store.refreshTokens.delete(id);
        count++;
      }
    }
    return Promise.resolve(count);
  }
}

// ---------------------------------------------------------------------------
// games
// ---------------------------------------------------------------------------

export class MemoryGamesRepository implements GamesRepository {
  constructor(private readonly store: MemoryStore) {}

  create(game: NewGame): Promise<GameRecord> {
    const now = new Date();
    const record: GameRecord = {
      id: newObjectId(),
      status: 'in_progress',
      config: clone(game.config),
      length: game.length,
      seedHash: game.seedHash,
      seed: null,
      isPrivate: game.isPrivate,
      tableId: game.tableId,
      players: game.players.map((player) => ({
        ...player,
        finalScore: null,
        placement: null,
        netScore: null,
        disconnects: 0,
        afkTakeover: false,
      })),
      hands: [],
      startedAt: now,
      endedAt: null,
      durationMs: null,
      ratingApplied: false,
      recovered: false,
      createdAt: now,
      updatedAt: now,
    };
    this.store.games.set(record.id, record);
    return Promise.resolve(clone(record));
  }

  findById(id: string): Promise<GameRecord | null> {
    const found = this.store.games.get(id);
    return Promise.resolve(found === undefined ? null : clone(found));
  }

  findRecoverable(since: Date): Promise<GameRecord[]> {
    const out: GameRecord[] = [];
    for (const game of this.store.games.values()) {
      if (game.status !== 'in_progress') continue;
      if (game.updatedAt.getTime() < since.getTime()) continue;
      out.push(clone(game));
    }
    out.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return Promise.resolve(out);
  }

  appendHand(gameId: string, hand: GameHandRecord): Promise<void> {
    return attempt(() => {
      const game = this.require(gameId);
      game.hands.push(clone(hand));
      game.updatedAt = new Date();
    });
  }

  markAbandoned(gameId: string, at: Date): Promise<void> {
    const game = this.store.games.get(gameId);
    if (game !== undefined && game.status === 'in_progress') {
      game.status = 'abandoned';
      game.endedAt = at;
      game.updatedAt = at;
    }
    return Promise.resolve();
  }

  markRecovered(gameId: string, at: Date): Promise<void> {
    const game = this.store.games.get(gameId);
    if (game !== undefined) {
      game.recovered = true;
      game.updatedAt = at;
    }
    return Promise.resolve();
  }

  finalise(
    finalisation: GameFinalisation,
    stats: readonly StatsDelta[],
    rated: readonly RatedPlayer[] | null,
  ): Promise<boolean> {
    return attempt(() => this.finaliseSync(finalisation, stats, rated));
  }

  private finaliseSync(
    finalisation: GameFinalisation,
    stats: readonly StatsDelta[],
    rated: readonly RatedPlayer[] | null,
  ): boolean {
    const game = this.require(finalisation.gameId);
    // The idempotency guard of `docs/09-database.md`: re-running recovery cannot double-count.
    if (game.ratingApplied) return false;

    game.status = 'finished';
    game.seed = finalisation.seed;
    game.endedAt = finalisation.endedAt;
    game.durationMs = finalisation.endedAt.getTime() - game.startedAt.getTime();
    game.ratingApplied = true;
    game.updatedAt = finalisation.endedAt;
    for (const placement of finalisation.placements) {
      const player = game.players[placement.seat];
      if (player === undefined) continue;
      player.finalScore = placement.finalScore;
      player.placement = placement.place;
      player.netScore = placement.netScore;
      player.disconnects = finalisation.disconnects[placement.seat] ?? 0;
      player.afkTakeover = finalisation.afkTakeover[placement.seat] ?? false;
    }

    for (const delta of stats) {
      const previous = this.store.playerStats.get(delta.userId) ?? null;
      this.store.playerStats.set(
        delta.userId,
        applyStatsDelta(previous, delta, finalisation.endedAt),
      );
    }

    if (rated !== null) {
      // Read all four first, then write all four — the same pre-game-ratings rule the transaction
      // enforces, for the same reason: otherwise the result depends on seat order.
      const current = rated.map(
        (player): Glicko => {
          const existing = this.store.ratings.get(player.userId);
          return existing === undefined
            ? startingGlicko()
            : { rating: existing.rating, rd: existing.rd, volatility: existing.volatility };
        },
      );
      const next = rateGame(current, rated);
      for (const [index, player] of rated.entries()) {
        const existing = this.store.ratings.get(player.userId);
        this.store.ratings.set(player.userId, {
          userId: player.userId,
          seasonId: null,
          ...next[index]!,
          gamesRated: (existing?.gamesRated ?? 0) + 1,
          updatedAt: finalisation.endedAt,
        });
      }
    }
    return true;
  }

  listForUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }> {
    return this.page(userId, limit, cursor, () => true);
  }

  listFinishedForUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }> {
    return this.page(userId, limit, cursor, (game) => game.status === 'finished');
  }

  private page(
    userId: string,
    limit: number,
    cursor: string | undefined,
    keep: (game: GameRecord) => boolean,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }> {
    const all = [...this.store.games.values()]
      .filter((game) => game.players.some((player) => player.userId === userId) && keep(game))
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || (a.id < b.id ? 1 : -1));
    const start = cursor === undefined ? 0 : all.findIndex((game) => game.id === cursor) + 1;
    const page = all.slice(start, start + limit);
    const nextCursor = start + limit < all.length ? (page.at(-1)?.id ?? null) : null;
    return Promise.resolve({ games: page.map(clone), nextCursor });
  }

  countForUser(userId: string): Promise<number> {
    let count = 0;
    for (const game of this.store.games.values()) {
      if (game.players.some((player) => player.userId === userId)) count++;
    }
    return Promise.resolve(count);
  }

  private require(id: string): GameRecord {
    const game = this.store.games.get(id);
    if (game === undefined) throw new Error(`No such game: ${id}`);
    return game;
  }
}

// ---------------------------------------------------------------------------
// gameEvents
// ---------------------------------------------------------------------------

export class MemoryGameEventsRepository implements GameEventsRepository {
  constructor(private readonly store: MemoryStore) {}

  append(append: EventAppend, bucketSize: number): Promise<void> {
    if (append.events.length === 0 && append.actions.length === 0) return Promise.resolve();
    const buckets = this.store.gameEvents.get(append.gameId) ?? [];
    this.store.gameEvents.set(append.gameId, buckets);

    for (const entry of append.events) {
      let tail = buckets.at(-1);
      if (tail === undefined || tail.count >= bucketSize) {
        tail = {
          id: newObjectId(),
          gameId: append.gameId,
          bucket: buckets.length,
          seqFrom: entry.seq,
          seqTo: entry.seq,
          count: 0,
          events: [],
          actions: [],
          createdAt: new Date(),
        };
        buckets.push(tail);
      }
      tail.events.push(clone(entry.event));
      tail.seqTo = entry.seq;
      tail.count += 1;
    }

    // Actions ride in whichever bucket is open when they are flushed. They are read back by
    // concatenating buckets in order, so only their relative order matters — and appends are
    // ordered by construction, because every one of them comes out of the same serial drain loop.
    if (append.actions.length > 0) {
      let tail = buckets.at(-1);
      if (tail === undefined) {
        tail = {
          id: newObjectId(),
          gameId: append.gameId,
          bucket: 0,
          seqFrom: 0,
          seqTo: 0,
          count: 0,
          events: [],
          actions: [],
          createdAt: new Date(),
        };
        buckets.push(tail);
      }
      tail.actions.push(...clone(append.actions));
    }
    return Promise.resolve();
  }

  read(gameId: string): Promise<GameEventBucketRecord[]> {
    return Promise.resolve(clone(this.store.gameEvents.get(gameId) ?? []));
  }

  async readLog(
    gameId: string,
  ): Promise<{ events: { seq: number; event: unknown }[]; actions: LoggedAction[] }> {
    const buckets = await this.read(gameId);
    const events: { seq: number; event: unknown }[] = [];
    const actions: LoggedAction[] = [];
    for (const bucket of buckets) {
      bucket.events.forEach((event, index) => {
        events.push({ seq: bucket.seqFrom + index, event });
      });
      actions.push(...bucket.actions);
    }
    return { events, actions };
  }

  deleteForGame(gameId: string): Promise<number> {
    const buckets = this.store.gameEvents.get(gameId) ?? [];
    this.store.gameEvents.delete(gameId);
    return Promise.resolve(buckets.length);
  }
}

// ---------------------------------------------------------------------------
// stats, ratings and bot profiles
// ---------------------------------------------------------------------------

export class MemoryStatsRepository implements StatsRepository {
  constructor(private readonly store: MemoryStore) {}

  findStats(userId: string): Promise<PlayerStatsRecord | null> {
    const found = this.store.playerStats.get(userId);
    return Promise.resolve(found === undefined ? null : clone(found));
  }

  findRating(userId: string): Promise<RatingRecord | null> {
    const found = this.store.ratings.get(userId);
    return Promise.resolve(found === undefined ? null : clone(found));
  }

  replaceStats(stats: PlayerStatsRecord): Promise<void> {
    this.store.playerStats.set(stats.userId, clone(stats));
    return Promise.resolve();
  }

  sampleUserIds(limit: number, after?: string): Promise<string[]> {
    // Sorted by id, matching Mongo's `{ userId: 1 }` — the paging contract is the ordering, and a
    // `Map`'s insertion order is not it.
    const ids = [...this.store.playerStats.keys()].sort();
    const start = after === undefined ? 0 : ids.findIndex((id) => id > after);
    if (start < 0) return Promise.resolve([]);
    return Promise.resolve(ids.slice(start, start + limit));
  }
}

export class MemoryBotProfilesRepository implements BotProfilesRepository {
  constructor(private readonly store: MemoryStore) {}

  seed(profiles: readonly BotProfileRecord[]): Promise<void> {
    for (const profile of profiles) {
      const existing = this.store.botProfiles.get(profile.key);
      // `params` is never overwritten: `docs/09-database.md` makes the blob the operator's, so a
      // deploy must not silently undo a difficulty they retuned.
      this.store.botProfiles.set(profile.key, {
        ...clone(profile),
        params: existing?.params ?? clone(profile.params),
      });
    }
    return Promise.resolve();
  }

  listEnabled(): Promise<BotProfileRecord[]> {
    return Promise.resolve(
      [...this.store.botProfiles.values()].filter((profile) => profile.enabled).map(clone),
    );
  }
}

/** All six repositories over one store — what a test or a no-database run wires up. */
export function memoryRepositories(store = new MemoryStore()): {
  store: MemoryStore;
  users: MemoryUsersRepository;
  refreshTokens: MemoryRefreshTokensRepository;
  games: MemoryGamesRepository;
  gameEvents: MemoryGameEventsRepository;
  stats: MemoryStatsRepository;
  botProfiles: MemoryBotProfilesRepository;
} {
  return {
    store,
    users: new MemoryUsersRepository(store),
    refreshTokens: new MemoryRefreshTokensRepository(store),
    games: new MemoryGamesRepository(store),
    gameEvents: new MemoryGameEventsRepository(store),
    stats: new MemoryStatsRepository(store),
    botProfiles: new MemoryBotProfilesRepository(store),
  };
}
