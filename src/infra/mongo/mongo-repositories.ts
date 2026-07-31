/**
 * The repositories, backed by Mongoose.
 *
 * Spec: `docs/09-database.md`.
 *
 * Every method maps documents to the plain records of `records.ts` at its own boundary, so nothing
 * hydrated leaves this file — that is the rule the doc states, and the reason the services can be
 * tested against `memory-repositories.ts` at all.
 *
 * Reads are `.lean()`: a hydrated Mongoose document costs a proxy per field and we never save one
 * back. Writes go through the models rather than the raw collections, so `strict: 'throw'` still
 * catches a field the schema does not know about.
 *
 * **On the document types below.** The fields `schemas.ts` declares as `Mixed` — `config`,
 * `hands`, `events`, `actions` — are `unknown` here and cast once, at the mapping function. That
 * is deliberate symmetry: the database does not know their shape either, and `records.ts` is the
 * single place their real shape is stated.
 */

import mongoose from 'mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';

import { GAME_EVENTS_TTL_SECONDS } from './indexes.js';
import { applyStatsDelta } from './player-stats.js';
import { DEFAULT_USER_SETTINGS } from './records.js';
import type {
  BotProfileRecord,
  EventAppend,
  GameEventBucketRecord,
  GameFinalisation,
  GameHandRecord,
  GamePlayerRecord,
  GameRecord,
  GameStatus,
  LoggedAction,
  NewGame,
  NewRefreshToken,
  NewUser,
  PlayerStatsRecord,
  RatingRecord,
  RefreshTokenRecord,
  StatsDelta,
  UserFlags,
  UserRecord,
  UserSettings,
  UserStatus,
} from './records.js';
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
import { rateGame, startingGlicko } from './rating.js';
import type { Glicko, RatedPlayer } from './rating.js';
import { MODELS } from './schemas.js';
import type { ModelName } from './schemas.js';
import type { GameLength, RuleConfig } from '@contracts/actions.js';

const { Types } = mongoose;
type ObjectId = mongoose.Types.ObjectId;

function oid(hex: string): ObjectId {
  return new Types.ObjectId(hex);
}

function toHex(id: ObjectId | null | undefined): string | null {
  return id == null ? null : id.toHexString();
}

/** Mongo's duplicate-key error, translated so callers never branch on a driver code. */
const DUPLICATE_KEY = 11000;

function rethrowDuplicate(error: unknown, fallbackField: string): never {
  const candidate = error as { code?: unknown; keyPattern?: Record<string, unknown> } | null;
  if (candidate !== null && typeof candidate === 'object' && candidate.code === DUPLICATE_KEY) {
    throw new DuplicateKeyError(Object.keys(candidate.keyPattern ?? {})[0] ?? fallbackField);
  }
  throw error instanceof Error ? error : new Error(String(error));
}

// ---------------------------------------------------------------------------
// Document shapes — flat by design; see the header note.
// ---------------------------------------------------------------------------

interface UserDoc {
  _id: ObjectId;
  displayName: string;
  displayNameLower: string;
  email: string | null;
  passwordHash: string | null;
  isGuest: boolean;
  avatarId: string;
  settings: UserSettings;
  tokenVersion: number;
  status: UserStatus;
  flags: UserFlags;
  createdAt: Date;
  lastSeenAt: Date;
}

interface RefreshTokenDoc {
  _id: ObjectId;
  userId: ObjectId;
  tokenHash: string;
  familyId: ObjectId;
  expiresAt: Date;
  revokedAt: Date | null;
  userAgent: string;
  createdAt: Date;
}

interface GamePlayerDoc extends Omit<GamePlayerRecord, 'userId'> {
  userId: ObjectId | null;
}

interface GameDoc {
  _id: ObjectId;
  status: GameStatus;
  config: unknown;
  length: GameLength;
  seedHash: string;
  seed: string | null;
  isPrivate: boolean;
  tableId: ObjectId;
  players: GamePlayerDoc[];
  hands: unknown[];
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number | null;
  ratingApplied: boolean;
  recovered: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface GameEventBucketDoc {
  _id: ObjectId;
  gameId: ObjectId;
  bucket: number;
  seqFrom: number;
  seqTo: number;
  count: number;
  events: unknown[];
  actions: unknown[];
  createdAt: Date;
}

interface PlayerStatsDoc extends Omit<PlayerStatsRecord, 'userId' | 'seasonId'> {
  _id: ObjectId;
  userId: ObjectId;
  seasonId: ObjectId | null;
}

interface RatingDoc extends Omit<RatingRecord, 'userId' | 'seasonId'> {
  _id: ObjectId;
  userId: ObjectId;
  seasonId: ObjectId | null;
}

interface BotProfileDoc extends BotProfileRecord {
  _id: ObjectId;
}

/**
 * Models, registered once per connection.
 *
 * `connection.model()` throws `OverwriteModelError` on a second registration — which a test that
 * builds two applications over one connection would hit — and `connection.models` is the
 * documented way to ask whether that already happened.
 *
 * **The cast is load-bearing.** Calling `connection.model<T>(…)` with `T` still a type *parameter*
 * makes Mongoose expand its model generics symbolically, and the expansion does not terminate in
 * any practical amount of memory: `npm run typecheck` dies on an 8 GB heap after thirty seconds.
 * Registering untyped and asserting the result costs nothing at runtime, and the type each caller
 * asks for is checked at its own call site, which is where it matters.
 */
export function modelFor<T>(connection: Connection, name: ModelName): Model<T> {
  const existing: unknown = connection.models[name];
  if (existing !== undefined) return existing as Model<T>;
  const entry = MODELS[name];
  const registered: unknown = connection.model(name, entry.schema, entry.collection);
  return registered as Model<T>;
}

/**
 * Whether this deployment can run a transaction — a replica set or a mongos, never a standalone.
 *
 * `docs/09-database.md` requires one for the game-end write and notes that Atlas provides a
 * replica set at every tier, so production always can. A developer's standalone `mongod` cannot,
 * and the fallback in {@link MongoGamesRepository.finalise} exists for them alone.
 */
export async function supportsTransactions(connection: Connection): Promise<boolean> {
  const db = connection.db;
  if (db === undefined) return false;
  try {
    const info = (await db.admin().command({ hello: 1 })) as { setName?: string; msg?: string };
    return info.setName !== undefined || info.msg === 'isdbgrid';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

function toUser(doc: UserDoc): UserRecord {
  return {
    id: doc._id.toHexString(),
    displayName: doc.displayName,
    displayNameLower: doc.displayNameLower,
    email: doc.email,
    passwordHash: doc.passwordHash,
    isGuest: doc.isGuest,
    avatarId: doc.avatarId,
    settings: doc.settings,
    tokenVersion: doc.tokenVersion,
    status: doc.status,
    flags: doc.flags,
    createdAt: doc.createdAt,
    lastSeenAt: doc.lastSeenAt,
  };
}

export class MongoUsersRepository implements UsersRepository {
  private readonly model: Model<UserDoc>;
  private readonly connection: Connection;

  constructor(connection: Connection) {
    this.connection = connection;
    this.model = modelFor<UserDoc>(connection, 'User');
  }

  async create(user: NewUser): Promise<UserRecord> {
    const now = new Date();
    const doc: UserDoc = {
      _id: new Types.ObjectId(),
      displayName: user.displayName,
      displayNameLower: user.displayName.toLowerCase(),
      email: user.email ?? null,
      passwordHash: user.passwordHash ?? null,
      isGuest: user.isGuest,
      avatarId: user.avatarId ?? 'default',
      settings: structuredClone(DEFAULT_USER_SETTINGS),
      tokenVersion: 0,
      status: 'active',
      flags: { illegalActionDisconnects: 0, lastFlaggedAt: null },
      createdAt: now,
      lastSeenAt: now,
    };
    try {
      await this.model.create(doc);
    } catch (error) {
      rethrowDuplicate(error, 'displayName');
    }
    return toUser(doc);
  }

  async findById(id: string): Promise<UserRecord | null> {
    const doc = await this.model.findById(oid(id)).lean<UserDoc | null>().exec();
    return doc === null ? null : toUser(doc);
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const doc = await this.model.findOne({ email }).lean<UserDoc | null>().exec();
    return doc === null ? null : toUser(doc);
  }

  async findByDisplayName(displayName: string): Promise<UserRecord | null> {
    const doc = await this.model
      .findOne({ displayNameLower: displayName.toLowerCase() })
      .lean<UserDoc | null>()
      .exec();
    return doc === null ? null : toUser(doc);
  }

  async update(id: string, patch: UserPatch): Promise<UserRecord> {
    const set: Record<string, unknown> = {};
    if (patch.displayName !== undefined) {
      set['displayName'] = patch.displayName;
      set['displayNameLower'] = patch.displayName.toLowerCase();
    }
    if (patch.email !== undefined) set['email'] = patch.email;
    if (patch.passwordHash !== undefined) set['passwordHash'] = patch.passwordHash;
    if (patch.isGuest !== undefined) set['isGuest'] = patch.isGuest;
    if (patch.avatarId !== undefined) set['avatarId'] = patch.avatarId;
    if (patch.status !== undefined) set['status'] = patch.status;
    if (patch.lastSeenAt !== undefined) set['lastSeenAt'] = patch.lastSeenAt;
    // Settings are patched key by key, so a partial update never blanks the rest of the object.
    for (const [key, value] of Object.entries(patch.settings ?? {})) {
      set[`settings.${key}`] = value;
    }

    let doc: UserDoc | null;
    try {
      doc = await this.model
        .findByIdAndUpdate(oid(id), { $set: set }, { new: true })
        .lean<UserDoc | null>()
        .exec();
    } catch (error) {
      rethrowDuplicate(error, 'displayName');
    }
    if (doc === null) throw new Error(`No such user: ${id}`);
    return toUser(doc);
  }

  async bumpTokenVersion(id: string): Promise<number> {
    const doc = await this.model
      .findByIdAndUpdate(oid(id), { $inc: { tokenVersion: 1 } }, { new: true })
      .lean<UserDoc | null>()
      .exec();
    if (doc === null) throw new Error(`No such user: ${id}`);
    return doc.tokenVersion;
  }

  async touchLastSeen(id: string, at: Date): Promise<void> {
    await this.model.updateOne({ _id: oid(id) }, { $set: { lastSeenAt: at } }).exec();
  }

  async flagIllegalActions(id: string, at: Date): Promise<void> {
    await this.model
      .updateOne(
        { _id: oid(id) },
        { $inc: { 'flags.illegalActionDisconnects': 1 }, $set: { 'flags.lastFlaggedAt': at } },
      )
      .exec();
  }

  async findReapableGuests(before: Date, minGames: number, limit: number): Promise<UserRecord[]> {
    const candidates = await this.model
      .find({ isGuest: true, status: { $ne: 'deleted' }, lastSeenAt: { $lt: before } })
      .sort({ lastSeenAt: 1 })
      // The stats lookup below excludes some of these, so over-fetching is what stops the job
      // returning an empty page whenever most candidates turn out to have played.
      .limit(limit * 4)
      .lean<UserDoc[]>()
      .exec();
    if (candidates.length === 0) return [];

    const stats = modelFor<PlayerStatsDoc>(this.connection, 'PlayerStats');
    const played = await stats
      .find({ userId: { $in: candidates.map((doc) => doc._id) }, games: { $gte: minGames } })
      .select({ userId: 1 })
      .lean<{ userId: ObjectId }[]>()
      .exec();
    const excluded = new Set(played.map((row) => row.userId.toHexString()));

    return candidates
      .filter((doc) => !excluded.has(doc._id.toHexString()))
      .slice(0, limit)
      .map(toUser);
  }

  async anonymise(id: string, at: Date): Promise<boolean> {
    const displayName = `Deleted player ${id.slice(-6)}`;
    const result = await this.model
      .updateOne(
        { _id: oid(id) },
        {
          $set: {
            displayName,
            displayNameLower: displayName.toLowerCase(),
            email: null,
            passwordHash: null,
            status: 'deleted',
            lastSeenAt: at,
          },
          $inc: { tokenVersion: 1 },
        },
      )
      .exec();
    return result.matchedCount > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const result = await this.model.deleteOne({ _id: oid(id) }).exec();
    return result.deletedCount > 0;
  }
}

// ---------------------------------------------------------------------------
// refreshTokens
// ---------------------------------------------------------------------------

function toRefreshToken(doc: RefreshTokenDoc): RefreshTokenRecord {
  return {
    id: doc._id.toHexString(),
    userId: doc.userId.toHexString(),
    tokenHash: doc.tokenHash,
    familyId: doc.familyId.toHexString(),
    expiresAt: doc.expiresAt,
    revokedAt: doc.revokedAt,
    userAgent: doc.userAgent,
    createdAt: doc.createdAt,
  };
}

export class MongoRefreshTokensRepository implements RefreshTokensRepository {
  private readonly model: Model<RefreshTokenDoc>;

  constructor(connection: Connection) {
    this.model = modelFor<RefreshTokenDoc>(connection, 'RefreshToken');
  }

  async create(token: NewRefreshToken): Promise<RefreshTokenRecord> {
    const doc: RefreshTokenDoc = {
      _id: new Types.ObjectId(),
      userId: oid(token.userId),
      tokenHash: token.tokenHash,
      familyId: oid(token.familyId),
      expiresAt: token.expiresAt,
      revokedAt: null,
      userAgent: token.userAgent,
      createdAt: new Date(),
    };
    try {
      await this.model.create(doc);
    } catch (error) {
      rethrowDuplicate(error, 'tokenHash');
    }
    return toRefreshToken(doc);
  }

  async findByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    const doc = await this.model.findOne({ tokenHash }).lean<RefreshTokenDoc | null>().exec();
    return doc === null ? null : toRefreshToken(doc);
  }

  async revoke(id: string, at: Date): Promise<void> {
    await this.model
      .updateOne({ _id: oid(id), revokedAt: null }, { $set: { revokedAt: at } })
      .exec();
  }

  async revokeFamily(familyId: string, at: Date): Promise<number> {
    const result = await this.model
      .updateMany({ familyId: oid(familyId), revokedAt: null }, { $set: { revokedAt: at } })
      .exec();
    return result.modifiedCount;
  }

  async revokeAllForUser(userId: string, at: Date): Promise<number> {
    const result = await this.model
      .updateMany({ userId: oid(userId), revokedAt: null }, { $set: { revokedAt: at } })
      .exec();
    return result.modifiedCount;
  }

  async purgeExpired(now: Date): Promise<number> {
    const result = await this.model.deleteMany({ expiresAt: { $lte: now } }).exec();
    return result.deletedCount;
  }
}

// ---------------------------------------------------------------------------
// games
// ---------------------------------------------------------------------------

function toGame(doc: GameDoc): GameRecord {
  return {
    id: doc._id.toHexString(),
    status: doc.status,
    config: doc.config as RuleConfig,
    length: doc.length,
    seedHash: doc.seedHash,
    seed: doc.seed,
    isPrivate: doc.isPrivate,
    tableId: doc.tableId.toHexString(),
    players: doc.players.map((player) => ({ ...player, userId: toHex(player.userId) })),
    hands: doc.hands as GameHandRecord[],
    startedAt: doc.startedAt,
    endedAt: doc.endedAt,
    durationMs: doc.durationMs,
    ratingApplied: doc.ratingApplied,
    recovered: doc.recovered,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export class MongoGamesRepository implements GamesRepository {
  private readonly model: Model<GameDoc>;
  private readonly connection: Connection;
  /** Resolved once and cached — a `hello` per game end is a round-trip for a constant. */
  private transactional: Promise<boolean> | null = null;

  constructor(
    connection: Connection,
    private readonly options: { allowNonTransactionalFinalise: boolean },
  ) {
    this.connection = connection;
    this.model = modelFor<GameDoc>(connection, 'Game');
  }

  async create(game: NewGame): Promise<GameRecord> {
    const now = new Date();
    const doc: GameDoc = {
      _id: new Types.ObjectId(),
      status: 'in_progress',
      config: game.config,
      length: game.length,
      seedHash: game.seedHash,
      seed: null,
      isPrivate: game.isPrivate,
      tableId: oid(game.tableId),
      players: game.players.map((player) => ({
        ...player,
        userId: player.userId == null ? null : oid(player.userId),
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
    await this.model.create(doc);
    return toGame(doc);
  }

  async findById(id: string): Promise<GameRecord | null> {
    const doc = await this.model.findById(oid(id)).lean<GameDoc | null>().exec();
    return doc === null ? null : toGame(doc);
  }

  async findRecoverable(since: Date): Promise<GameRecord[]> {
    const docs = await this.model
      .find({ status: 'in_progress', updatedAt: { $gte: since } })
      .sort({ updatedAt: -1 })
      .lean<GameDoc[]>()
      .exec();
    return docs.map(toGame);
  }

  async appendHand(gameId: string, hand: GameHandRecord): Promise<void> {
    await this.model
      .updateOne({ _id: oid(gameId) }, { $push: { hands: hand }, $set: { updatedAt: new Date() } })
      .exec();
  }

  async markAbandoned(gameId: string, at: Date): Promise<void> {
    await this.model
      .updateOne(
        { _id: oid(gameId), status: 'in_progress' },
        { $set: { status: 'abandoned', endedAt: at, updatedAt: at } },
      )
      .exec();
  }

  async markRecovered(gameId: string, at: Date): Promise<void> {
    await this.model
      .updateOne({ _id: oid(gameId) }, { $set: { recovered: true, updatedAt: at } })
      .exec();
  }

  /**
   * The game-end write.
   *
   * `docs/09-database.md`: *"The game-end write is the only place a transaction is genuinely
   * needed (a partial stats update is worse than a failed one)."* The `ratingApplied: false` guard
   * lives in the *filter*, so a live game end racing a recovery leaves exactly one winner and the
   * loser returns `false` having written nothing.
   */
  async finalise(
    finalisation: GameFinalisation,
    stats: readonly StatsDelta[],
    rated: readonly RatedPlayer[] | null,
  ): Promise<boolean> {
    this.transactional ??= supportsTransactions(this.connection);
    if (await this.transactional) {
      const session = await this.connection.startSession();
      try {
        let applied = false;
        await session.withTransaction(async () => {
          applied = await this.writeFinalisation(finalisation, stats, rated, session);
        });
        return applied;
      } finally {
        await session.endSession();
      }
    }

    if (!this.options.allowNonTransactionalFinalise) {
      throw new Error(
        'The game-end write needs a replica set (docs/09-database.md §Write strategy). This ' +
          'deployment reports a standalone mongod and NODE_ENV is production, so the write is ' +
          'refused rather than applied in pieces.',
      );
    }
    // Development against a standalone `mongod`. The sequence is identical and `ratingApplied`
    // still makes it idempotent; what is given up is atomicity between the game and the stats —
    // a risk a laptop may take and a production deployment may not.
    return this.writeFinalisation(finalisation, stats, rated, undefined);
  }

  private async writeFinalisation(
    finalisation: GameFinalisation,
    stats: readonly StatsDelta[],
    rated: readonly RatedPlayer[] | null,
    session: ClientSession | undefined,
  ): Promise<boolean> {
    const withSession = session === undefined ? {} : { session };
    const set: Record<string, unknown> = {
      status: 'finished',
      seed: finalisation.seed,
      endedAt: finalisation.endedAt,
      ratingApplied: true,
      updatedAt: finalisation.endedAt,
    };
    for (const placement of finalisation.placements) {
      set[`players.${placement.seat}.finalScore`] = placement.finalScore;
      set[`players.${placement.seat}.placement`] = placement.place;
      set[`players.${placement.seat}.netScore`] = placement.netScore;
      set[`players.${placement.seat}.disconnects`] = finalisation.disconnects[placement.seat] ?? 0;
      set[`players.${placement.seat}.afkTakeover`] =
        finalisation.afkTakeover[placement.seat] ?? false;
    }

    const game = await this.model
      .findOneAndUpdate(
        { _id: oid(finalisation.gameId), ratingApplied: false },
        { $set: set },
        { new: false, ...withSession },
      )
      .lean<GameDoc | null>()
      .exec();
    if (game === null) return false;

    await this.model
      .updateOne(
        { _id: oid(finalisation.gameId) },
        { $set: { durationMs: finalisation.endedAt.getTime() - game.startedAt.getTime() } },
        withSession,
      )
      .exec();

    const statsModel = modelFor<PlayerStatsDoc>(this.connection, 'PlayerStats');
    const ratingsModel = modelFor<RatingDoc>(this.connection, 'Rating');

    for (const delta of stats) {
      const existing = await statsModel
        .findOne({ userId: oid(delta.userId), scope: 'lifetime', seasonId: null })
        .session(session ?? null)
        .lean<PlayerStatsDoc | null>()
        .exec();
      const next = applyStatsDelta(
        existing === null ? null : { ...existing, userId: delta.userId, seasonId: null },
        delta,
        finalisation.endedAt,
      );
      const { userId: _user, seasonId: _season, ...fields } = next;
      await statsModel
        .updateOne(
          { userId: oid(delta.userId), scope: 'lifetime', seasonId: null },
          { $set: fields },
          { upsert: true, ...withSession },
        )
        .exec();
    }

    await this.writeRatings(rated, finalisation.endedAt, ratingsModel, session);
    return true;
  }

  /**
   * `docs/09-database.md`: *"v1 computes and stores a rating after every game but does not surface
   * it."*
   *
   * The four reads happen before any of the four writes, so every player is rated against the
   * others' *pre-game* numbers — inside the same transaction as the stats, which is what makes the
   * `ratingApplied` guard cover ratings too.
   */
  private async writeRatings(
    rated: readonly RatedPlayer[] | null,
    at: Date,
    ratingsModel: Model<RatingDoc>,
    session: ClientSession | undefined,
  ): Promise<void> {
    if (rated === null) return;
    const withSession = session === undefined ? {} : { session };

    const current: Glicko[] = [];
    for (const player of rated) {
      const doc = await ratingsModel
        .findOne({ userId: oid(player.userId), seasonId: null })
        .session(session ?? null)
        .lean<RatingDoc | null>()
        .exec();
      current.push(
        doc === null
          ? startingGlicko()
          : { rating: doc.rating, rd: doc.rd, volatility: doc.volatility },
      );
    }

    const next = rateGame(current, rated);
    for (const [index, player] of rated.entries()) {
      const glicko = next[index]!;
      await ratingsModel
        .updateOne(
          { userId: oid(player.userId), seasonId: null },
          { $set: { ...glicko, updatedAt: at }, $inc: { gamesRated: 1 } },
          { upsert: true, ...withSession },
        )
        .exec();
    }
  }

  listForUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }> {
    return this.page({ 'players.userId': oid(userId) }, limit, cursor);
  }

  listFinishedForUser(
    userId: string,
    limit: number,
    cursor?: string,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }> {
    return this.page({ 'players.userId': oid(userId), status: 'finished' }, limit, cursor);
  }

  /**
   * Keyset pagination on `_id`.
   *
   * The sort is `startedAt: -1, _id: -1` to use `{ 'players.userId': 1, startedAt: -1 }`, the index
   * `docs/09-database.md` calls *"the hottest query"* — but the *cursor* is the id alone, because
   * `_id` is monotonic in creation time and a compound cursor would have to be encoded and parsed.
   * The two agree except for games created in the same millisecond, where the id breaks the tie in
   * the same direction the sort does.
   */
  private async page(
    filter: Record<string, unknown>,
    limit: number,
    cursor?: string,
  ): Promise<{ games: GameRecord[]; nextCursor: string | null }> {
    const query = cursor === undefined ? filter : { ...filter, _id: { $lt: oid(cursor) } };
    const docs = await this.model
      .find(query)
      .sort({ startedAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean<GameDoc[]>()
      .exec();
    const page = docs.slice(0, limit);
    return {
      games: page.map(toGame),
      nextCursor: docs.length > limit ? (page.at(-1)?._id.toHexString() ?? null) : null,
    };
  }

  countForUser(userId: string): Promise<number> {
    return this.model.countDocuments({ 'players.userId': oid(userId) }).exec();
  }
}

// ---------------------------------------------------------------------------
// gameEvents
// ---------------------------------------------------------------------------

export class MongoGameEventsRepository implements GameEventsRepository {
  private readonly model: Model<GameEventBucketDoc>;

  constructor(connection: Connection) {
    this.model = modelFor<GameEventBucketDoc>(connection, 'GameEventBucket');
  }

  /**
   * Append to the tail bucket, opening a new one when it fills.
   *
   * `docs/09-database.md`: *"One document per ~200 events, so no document approaches the 16 MB
   * limit and appends stay cheap."* The `count: { $lte: … }` in the filter is what keeps that true
   * under a concurrent append — a writer that loses the race matches nothing, puts its chunk back
   * and re-reads the tail, rather than pushing a bucket past the limit.
   */
  async append(append: EventAppend, bucketSize: number): Promise<void> {
    if (append.events.length === 0 && append.actions.length === 0) return;
    const gameId = oid(append.gameId);
    let events = [...append.events];
    let actions = [...append.actions];

    for (;;) {
      const tail = await this.model
        .findOne({ gameId })
        .sort({ bucket: -1 })
        .lean<GameEventBucketDoc | null>()
        .exec();

      const room = tail === null ? 0 : Math.max(0, bucketSize - tail.count);
      if (tail !== null && (room > 0 || events.length === 0)) {
        const chunk = events.splice(0, room);
        const push: Record<string, unknown> = { actions: { $each: actions } };
        if (chunk.length > 0) push['events'] = { $each: chunk.map((entry) => entry.event) };
        const result = await this.model
          .updateOne(
            { _id: tail._id, count: { $lte: bucketSize - chunk.length } },
            {
              $push: push,
              $inc: { count: chunk.length },
              ...(chunk.length > 0 ? { $max: { seqTo: chunk.at(-1)!.seq } } : {}),
            },
          )
          .exec();
        if (result.modifiedCount > 0) {
          actions = [];
          if (events.length === 0) return;
          continue;
        }
        events = [...chunk, ...events];
        continue;
      }

      const chunk = events.splice(0, bucketSize);
      const fallbackSeq = (tail?.seqTo ?? 0) + 1;
      await this.model.create({
        _id: new Types.ObjectId(),
        gameId,
        bucket: (tail?.bucket ?? -1) + 1,
        seqFrom: chunk[0]?.seq ?? fallbackSeq,
        seqTo: chunk.at(-1)?.seq ?? fallbackSeq,
        count: chunk.length,
        events: chunk.map((entry) => entry.event),
        actions,
        createdAt: new Date(),
      });
      actions = [];
      if (events.length === 0) return;
    }
  }

  async read(gameId: string): Promise<GameEventBucketRecord[]> {
    const docs = await this.model
      .find({ gameId: oid(gameId) })
      .sort({ bucket: 1 })
      .lean<GameEventBucketDoc[]>()
      .exec();
    return docs.map((doc) => ({
      id: doc._id.toHexString(),
      gameId: doc.gameId.toHexString(),
      bucket: doc.bucket,
      seqFrom: doc.seqFrom,
      seqTo: doc.seqTo,
      count: doc.count,
      events: doc.events as GameEventBucketRecord['events'],
      actions: doc.actions as LoggedAction[],
      createdAt: doc.createdAt,
    }));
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

  async deleteForGame(gameId: string): Promise<number> {
    const result = await this.model.deleteMany({ gameId: oid(gameId) }).exec();
    return result.deletedCount;
  }
}

// ---------------------------------------------------------------------------
// stats, ratings and bot profiles
// ---------------------------------------------------------------------------

export class MongoStatsRepository implements StatsRepository {
  private readonly stats: Model<PlayerStatsDoc>;
  private readonly ratings: Model<RatingDoc>;

  constructor(connection: Connection) {
    this.stats = modelFor<PlayerStatsDoc>(connection, 'PlayerStats');
    this.ratings = modelFor<RatingDoc>(connection, 'Rating');
  }

  async findStats(userId: string, scope = 'lifetime'): Promise<PlayerStatsRecord | null> {
    const doc = await this.stats
      .findOne({ userId: oid(userId), scope })
      .lean<PlayerStatsDoc | null>()
      .exec();
    return doc === null
      ? null
      : { ...doc, userId: doc.userId.toHexString(), seasonId: toHex(doc.seasonId) };
  }

  async findRating(userId: string): Promise<RatingRecord | null> {
    const doc = await this.ratings
      .findOne({ userId: oid(userId), seasonId: null })
      .lean<RatingDoc | null>()
      .exec();
    return doc === null
      ? null
      : { ...doc, userId: doc.userId.toHexString(), seasonId: toHex(doc.seasonId) };
  }

  async replaceStats(stats: PlayerStatsRecord): Promise<void> {
    const { userId, seasonId, ...fields } = stats;
    await this.stats
      .updateOne(
        {
          userId: oid(userId),
          scope: stats.scope,
          seasonId: seasonId === null ? null : oid(seasonId),
        },
        { $set: fields },
        { upsert: true },
      )
      .exec();
  }

  async sampleUserIds(limit: number, after?: string): Promise<string[]> {
    const filter: Record<string, unknown> = { scope: 'lifetime' };
    if (after !== undefined) filter['userId'] = { $gt: oid(after) };
    const docs = await this.stats
      .find(filter)
      .sort({ userId: 1 })
      .limit(limit)
      .select({ userId: 1 })
      .lean<{ userId: ObjectId }[]>()
      .exec();
    return docs.map((doc) => doc.userId.toHexString());
  }
}

export class MongoBotProfilesRepository implements BotProfilesRepository {
  private readonly model: Model<BotProfileDoc>;

  constructor(connection: Connection) {
    this.model = modelFor<BotProfileDoc>(connection, 'BotProfile');
  }

  async seed(profiles: readonly BotProfileRecord[]): Promise<void> {
    for (const profile of profiles) {
      await this.model
        .updateOne(
          { key: profile.key },
          {
            $set: {
              displayName: profile.displayName,
              level: profile.level,
              policy: profile.policy,
              enabled: profile.enabled,
            },
            // `params` only on insert: the blob belongs to the operator, and a deploy must not
            // undo a difficulty they retuned (`docs/09-database.md` → botProfiles).
            $setOnInsert: { params: profile.params },
          },
          { upsert: true },
        )
        .exec();
    }
  }

  async listEnabled(): Promise<BotProfileRecord[]> {
    const docs = await this.model.find({ enabled: true }).lean<BotProfileDoc[]>().exec();
    return docs.map(({ _id: _ignored, ...profile }) => profile);
  }
}

/** Re-exported so the migration and the tests agree on the event log's retention. */
export { GAME_EVENTS_TTL_SECONDS };
