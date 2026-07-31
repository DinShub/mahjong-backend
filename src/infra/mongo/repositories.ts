/**
 * Repository ports — what the services are allowed to know about storage.
 *
 * Spec: `docs/09-database.md` (*"Mongoose types never escape the repository layer"*);
 * `docs/06-backend.md` §6 (*"services with mocked repos"*).
 *
 * Every port here has two implementations: `mongo-repositories.ts` against a real database, and
 * `memory-repositories.ts` against a `Map`. `repositories.spec.ts` is one suite run against
 * both, so the in-memory store is not a mock that drifts — it is a second implementation held to
 * the same behaviour. That is what lets the table-actor, auth and crash-recovery suites run in
 * milliseconds without a database while still exercising the code paths production takes.
 */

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
  UserSettings,
} from './records.js';
import type { RatedPlayer } from './rating.js';

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export const USERS_REPOSITORY = Symbol('UsersRepository');
export const REFRESH_TOKENS_REPOSITORY = Symbol('RefreshTokensRepository');
export const GAMES_REPOSITORY = Symbol('GamesRepository');
export const GAME_EVENTS_REPOSITORY = Symbol('GameEventsRepository');
export const STATS_REPOSITORY = Symbol('StatsRepository');
export const BOT_PROFILES_REPOSITORY = Symbol('BotProfilesRepository');

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

/** Thrown when a unique index would be violated. Callers map it to a 409. */
export class DuplicateKeyError extends Error {
  constructor(readonly field: string) {
    super(`${field} is already taken`);
    this.name = 'DuplicateKeyError';
  }
}

/**
 * The mutable half of a user.
 *
 * `settings` is deliberately *not* part of the `Pick`: a caller patching one setting must not be
 * made to resend all seven, and intersecting the two forms would demand exactly that.
 */
export type UserPatch = Partial<
  Pick<
    UserRecord,
    'displayName' | 'email' | 'passwordHash' | 'isGuest' | 'avatarId' | 'status' | 'lastSeenAt'
  >
> & { settings?: Partial<UserSettings> };

export interface UsersRepository {
  create(user: NewUser): Promise<UserRecord>;
  findById(id: string): Promise<UserRecord | null>;
  findByEmail(email: string): Promise<UserRecord | null>;
  findByDisplayName(displayName: string): Promise<UserRecord | null>;
  /** Partial update of the mutable fields. Returns the stored record. */
  update(id: string, patch: UserPatch): Promise<UserRecord>;
  /** Invalidate every outstanding access JWT for the user. Returns the new version. */
  bumpTokenVersion(id: string): Promise<number>;
  touchLastSeen(id: string, at: Date): Promise<void>;
  /** `docs/05-realtime-protocol.md` §8 — record an illegal-action disconnect against the account. */
  flagIllegalActions(id: string, at: Date): Promise<void>;
  /**
   * Guests inactive since `before` who have played fewer than `minGames`.
   * `docs/09-database.md` → *"Guest reaping"*.
   */
  findReapableGuests(before: Date, minGames: number, limit: number): Promise<UserRecord[]>;
  /** GDPR deletion: the doc is kept but anonymised. Returns `false` if the user was already gone. */
  anonymise(id: string, at: Date): Promise<boolean>;
  deleteById(id: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// refreshTokens
// ---------------------------------------------------------------------------

export interface RefreshTokensRepository {
  create(token: NewRefreshToken): Promise<RefreshTokenRecord>;
  findByHash(tokenHash: string): Promise<RefreshTokenRecord | null>;
  revoke(id: string, at: Date): Promise<void>;
  /** Reuse detection: one rotated token replayed kills the whole family. */
  revokeFamily(familyId: string, at: Date): Promise<number>;
  revokeAllForUser(userId: string, at: Date): Promise<number>;
  /** The TTL index does this in Mongo; the in-memory store needs it explicitly. */
  purgeExpired(now: Date): Promise<number>;
}

// ---------------------------------------------------------------------------
// games
// ---------------------------------------------------------------------------

export interface GamesRepository {
  create(game: NewGame): Promise<GameRecord>;
  findById(id: string): Promise<GameRecord | null>;
  /** Crash recovery: `status: 'in_progress'` and `updatedAt` no older than `since`. */
  findRecoverable(since: Date): Promise<GameRecord[]>;
  appendHand(gameId: string, hand: GameHandRecord): Promise<void>;
  markAbandoned(gameId: string, at: Date): Promise<void>;
  markRecovered(gameId: string, at: Date): Promise<void>;
  /**
   * The game-end write of `docs/09-database.md` → *"Write strategy"*: status, seed, placements,
   * `playerStats` and `ratings`, in one transaction, guarded by `ratingApplied`.
   *
   * Returns `false` when `ratingApplied` was already set — re-running recovery cannot
   * double-count a game.
   *
   * `rated` is `null` for a game that does not count towards ratings (any bot seat — see
   * `rating.ts`), in which case the transaction still writes the stats and leaves every rating row
   * untouched. The four current ratings are read *inside* the transaction and fed to the pure
   * `rateGame()`, the same shape as `applyStatsDelta`: the arithmetic lives in one place and the
   * repository only moves documents.
   */
  finalise(
    finalisation: GameFinalisation,
    stats: readonly StatsDelta[],
    rated: readonly RatedPlayer[] | null,
  ): Promise<boolean>;
  /** A user's history, newest first. Cursor is the previous page's last game id. */
  listForUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }>;
  countForUser(userId: string): Promise<number>;
  /**
   * The same page, restricted to `status: 'finished'` — the recompute job's input.
   *
   * Separate from {@link listForUser} because the two want opposite things: the history list shows
   * an abandoned game because the player remembers playing it, and the stats pipeline must not
   * count it because the incremental path never did.
   */
  listFinishedForUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }>;
}

// ---------------------------------------------------------------------------
// gameEvents
// ---------------------------------------------------------------------------

export interface GameEventsRepository {
  /** Append to the tail bucket, opening new ones as it fills. Buckets hold `bucketSize` events. */
  append(append: EventAppend, bucketSize: number): Promise<void>;
  /** Every bucket for a game, in order. */
  read(gameId: string): Promise<GameEventBucketRecord[]>;
  /** Everything logged for a game, flattened — what recovery and the replay endpoint want. */
  readLog(
    gameId: string,
  ): Promise<{ events: { seq: number; event: unknown }[]; actions: LoggedAction[] }>;
  deleteForGame(gameId: string): Promise<number>;
}

// ---------------------------------------------------------------------------
// stats and ratings
// ---------------------------------------------------------------------------

export interface StatsRepository {
  findStats(userId: string, scope?: string): Promise<PlayerStatsRecord | null>;
  findRating(userId: string): Promise<RatingRecord | null>;
  /** Rebuild from scratch — `docs/09-database.md` → *"Stats pipeline"*, the cold path. Used by M5. */
  replaceStats(stats: PlayerStatsRecord): Promise<void>;
  /**
   * Users who have stats, for the nightly consistency check's *"random sample"*.
   *
   * `after` is a user id to start past, so a caller can walk the whole collection in pages without
   * holding a cursor open — and, given a random starting id, gets a different slice each night
   * without the store having to support `$sample`.
   */
  sampleUserIds(limit: number, after?: string): Promise<string[]>;
}

// ---------------------------------------------------------------------------
// botProfiles
// ---------------------------------------------------------------------------

export interface BotProfilesRepository {
  /** Upsert by `key`, never overwriting `params` an operator has changed. */
  seed(profiles: readonly BotProfileRecord[]): Promise<void>;
  listEnabled(): Promise<BotProfileRecord[]>;
}
