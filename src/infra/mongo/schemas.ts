/**
 * Mongoose schemas.
 *
 * Spec: `docs/09-database.md` — the shape of every collection.
 *
 * Three rules hold throughout:
 *
 * - **`autoIndex: false` everywhere.** Indexes come from `indexes.ts` via `scripts/migrate.ts`.
 * - **`strict: 'throw'`.** A field that is not in the schema is a bug in the writer, and silently
 *   dropping it is how a stats column ends up empty for a week before anyone notices.
 * - **`minimize: false`.** An empty `params: {}` on a bot profile means "no overrides", not
 *   "absent"; Mongoose's default would delete the key and the two would stop being distinguishable.
 *
 * Sub-documents get `_id: false`: `players[]` is indexed by seat and `hands[]` by hand number, so
 * an extra ObjectId per entry is bytes on the wire and a field nobody reads.
 */

import mongoose from 'mongoose';
import type { Schema as SchemaType } from 'mongoose';

const { Schema } = mongoose;

const schemaOptions = {
  autoIndex: false,
  strict: 'throw' as const,
  minimize: false,
  versionKey: false as const,
};

const subSchemaOptions = { _id: false, strict: 'throw' as const, minimize: false };

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

const userSettingsSchema = new Schema(
  {
    locale: { type: String, enum: ['en', 'ja'], required: true },
    yakuNaming: { type: String, enum: ['romaji', 'kanji', 'english'], required: true },
    theme: { type: String, required: true },
    tileSet: { type: String, required: true },
    sound: {
      type: new Schema(
        { sfx: { type: Number, required: true }, voice: { type: Number, required: true } },
        subSchemaOptions,
      ),
      required: true,
    },
    oneClickDiscard: { type: Boolean, required: true },
    reducedMotion: { type: Boolean, default: null },
  },
  subSchemaOptions,
);

export const userSchema = new Schema(
  {
    displayName: { type: String, required: true },
    displayNameLower: { type: String, required: true },
    email: { type: String, default: null },
    passwordHash: { type: String, default: null },
    isGuest: { type: Boolean, required: true },
    avatarId: { type: String, required: true },
    // Reserved for OAuth — `docs/09-database.md` marks `identities` [DEFERRED], but leaving it out
    // of the schema would make `strict: 'throw'` reject the first write that adds one.
    identities: {
      type: [
        new Schema(
          { provider: { type: String, required: true }, subject: { type: String, required: true } },
          subSchemaOptions,
        ),
      ],
      default: [],
    },
    settings: { type: userSettingsSchema, required: true },
    tokenVersion: { type: Number, required: true, default: 0 },
    status: { type: String, enum: ['active', 'suspended', 'deleted'], required: true },
    flags: {
      type: new Schema(
        {
          illegalActionDisconnects: { type: Number, required: true, default: 0 },
          lastFlaggedAt: { type: Date, default: null },
        },
        subSchemaOptions,
      ),
      required: true,
    },
    createdAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
  },
  schemaOptions,
);

// ---------------------------------------------------------------------------
// refreshTokens
// ---------------------------------------------------------------------------

export const refreshTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    tokenHash: { type: String, required: true },
    familyId: { type: Schema.Types.ObjectId, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    userAgent: { type: String, required: true, default: '' },
    createdAt: { type: Date, required: true },
  },
  schemaOptions,
);

// ---------------------------------------------------------------------------
// games
// ---------------------------------------------------------------------------

const gamePlayerSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, default: null },
    displayName: { type: String, required: true },
    avatarId: { type: String, required: true, default: 'default' },
    isBot: { type: Boolean, required: true },
    botLevel: { type: String, default: null },
    startingScore: { type: Number, required: true },
    finalScore: { type: Number, default: null },
    placement: { type: Number, default: null },
    netScore: { type: Number, default: null },
    disconnects: { type: Number, required: true, default: 0 },
    afkTakeover: { type: Boolean, required: true, default: false },
  },
  subSchemaOptions,
);

const handWinnerSchema = new Schema(
  {
    seat: { type: Number, required: true },
    from: { type: Number, required: true },
    han: { type: Number, required: true },
    fu: { type: Number, required: true },
    points: { type: Number, required: true },
    yaku: {
      type: [
        new Schema(
          { id: { type: String, required: true }, han: { type: Number, required: true } },
          subSchemaOptions,
        ),
      ],
      default: [],
    },
    yakuman: { type: [String], default: [] },
    dora: { type: Number, required: true },
    uraDora: { type: Number, required: true },
    redDora: { type: Number, required: true },
    limitName: { type: String, default: null },
  },
  subSchemaOptions,
);

const gameHandSchema = new Schema(
  {
    index: { type: Number, required: true },
    round: { type: Number, required: true },
    kyoku: { type: Number, required: true },
    honba: { type: Number, required: true },
    dealer: { type: Number, required: true },
    result: { type: String, enum: ['ron', 'tsumo', 'ryuukyoku'], required: true },
    ryuukyokuReason: { type: String, default: undefined },
    winners: { type: [handWinnerSchema], default: undefined },
    tenpaiAtDraw: { type: [Boolean], default: undefined },
    scoreDeltas: { type: [Number], required: true },
    scoresAfter: { type: [Number], required: true },
    turns: { type: Number, required: true },
    riichi: { type: [Number], default: [] },
    called: { type: [Number], default: [] },
  },
  subSchemaOptions,
);

export const gameSchema = new Schema(
  {
    status: { type: String, enum: ['in_progress', 'finished', 'abandoned'], required: true },
    config: { type: Schema.Types.Mixed, required: true },
    length: { type: String, enum: ['tonpuusen', 'hanchan'], required: true },
    seedHash: { type: String, required: true },
    seed: { type: String, default: null },
    isPrivate: { type: Boolean, required: true },
    tableId: { type: Schema.Types.ObjectId, required: true },
    players: { type: [gamePlayerSchema], required: true },
    hands: { type: [gameHandSchema], default: [] },
    startedAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
    ratingApplied: { type: Boolean, required: true, default: false },
    recovered: { type: Boolean, required: true, default: false },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  schemaOptions,
);

// ---------------------------------------------------------------------------
// gameEvents
// ---------------------------------------------------------------------------

/**
 * Events and actions are `Mixed`: they are discriminated unions the engine owns, and re-declaring
 * their shape here would be a third copy of the contract that only drift can come of. The zod
 * schemas in `contracts/schemas.ts` are the validation boundary; this collection stores what the
 * engine produced, verbatim.
 */
export const gameEventBucketSchema = new Schema(
  {
    gameId: { type: Schema.Types.ObjectId, required: true },
    bucket: { type: Number, required: true },
    seqFrom: { type: Number, required: true },
    seqTo: { type: Number, required: true },
    count: { type: Number, required: true },
    events: { type: [Schema.Types.Mixed], default: [] },
    actions: { type: [Schema.Types.Mixed], default: [] },
    createdAt: { type: Date, required: true },
  },
  schemaOptions,
);

// ---------------------------------------------------------------------------
// playerStats, ratings, botProfiles
// ---------------------------------------------------------------------------

export const playerStatsSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    scope: { type: String, enum: ['lifetime', 'season'], required: true },
    seasonId: { type: Schema.Types.ObjectId, default: null },
    games: { type: Number, required: true, default: 0 },
    hanchan: { type: Number, required: true, default: 0 },
    tonpuusen: { type: Number, required: true, default: 0 },
    placements: { type: [Number], required: true, default: [0, 0, 0, 0] },
    avgPlacement: { type: Number, required: true, default: 0 },
    totalNetScore: { type: Number, required: true, default: 0 },
    busts: { type: Number, required: true, default: 0 },
    hands: { type: Number, required: true, default: 0 },
    wins: { type: Number, required: true, default: 0 },
    winRate: { type: Number, required: true, default: 0 },
    dealIns: { type: Number, required: true, default: 0 },
    dealInRate: { type: Number, required: true, default: 0 },
    tsumoWins: { type: Number, required: true, default: 0 },
    riichiDeclared: { type: Number, required: true, default: 0 },
    riichiRate: { type: Number, required: true, default: 0 },
    riichiWinRate: { type: Number, required: true, default: 0 },
    callRate: { type: Number, required: true, default: 0 },
    tenpaiAtDraw: { type: Number, required: true, default: 0 },
    drawsPlayed: { type: Number, required: true, default: 0 },
    avgWinPoints: { type: Number, required: true, default: 0 },
    avgDealInPoints: { type: Number, required: true, default: 0 },
    avgWinTurn: { type: Number, required: true, default: 0 },
    yakuCounts: { type: Schema.Types.Mixed, required: true, default: {} },
    yakumanCount: { type: Number, required: true, default: 0 },
    updatedAt: { type: Date, required: true },
  },
  schemaOptions,
);

export const ratingSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    seasonId: { type: Schema.Types.ObjectId, default: null },
    rating: { type: Number, required: true },
    rd: { type: Number, required: true },
    volatility: { type: Number, required: true },
    gamesRated: { type: Number, required: true, default: 0 },
    updatedAt: { type: Date, required: true },
  },
  schemaOptions,
);

export const botProfileSchema = new Schema(
  {
    key: { type: String, required: true },
    displayName: { type: String, required: true },
    level: { type: String, enum: ['easy', 'normal', 'hard'], required: true },
    policy: { type: String, required: true },
    params: { type: Schema.Types.Mixed, required: true, default: {} },
    enabled: { type: Boolean, required: true, default: true },
  },
  schemaOptions,
);

export type ModelName =
  'User' | 'RefreshToken' | 'Game' | 'GameEventBucket' | 'PlayerStats' | 'Rating' | 'BotProfile';

export interface ModelDefinition {
  schema: SchemaType;
  /** Explicit — Mongoose's pluraliser is never allowed to name a collection for us. */
  collection: string;
}

/**
 * Model name → schema and collection.
 *
 * The `Record<ModelName, ModelDefinition>` annotation is load-bearing rather than decorative.
 * `new Schema({...})` infers a document type from its definition, and looking this table up with a
 * *variable* key (`MODELS[name]`, as `modelFor` does) forces TypeScript to materialise the union
 * of all seven of those inferred types at once. With the nesting in `gameSchema` that union
 * exhausts an 8 GB compiler heap. Declaring the value type as the non-generic `Schema` erases the
 * inference at this boundary, where nothing needs it: the shapes that matter are in `records.ts`.
 */
export const MODELS: Readonly<Record<ModelName, ModelDefinition>> = Object.freeze({
  User: { schema: userSchema, collection: 'users' },
  RefreshToken: { schema: refreshTokenSchema, collection: 'refreshTokens' },
  Game: { schema: gameSchema, collection: 'games' },
  GameEventBucket: { schema: gameEventBucketSchema, collection: 'gameEvents' },
  PlayerStats: { schema: playerStatsSchema, collection: 'playerStats' },
  Rating: { schema: ratingSchema, collection: 'ratings' },
  BotProfile: { schema: botProfileSchema, collection: 'botProfiles' },
});
