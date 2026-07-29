/**
 * The plain domain records that cross the repository boundary.
 *
 * Spec: `docs/09-database.md`.
 *
 * *"Mongoose types never escape the repository layer. Services receive plain domain objects."* —
 * so every id here is a hex string, every date a plain `Date`, and nothing carries a `_id`, a
 * `__v` or a hydrated document. A repository's job is to map between these and whatever the store
 * underneath actually holds; two stores implement the same ports (`repositories.ts`) and the same
 * contract test runs against both.
 *
 * Fields marked **[M3 addition]** are not in `docs/09-database.md`. Each one exists because a
 * backlog item could not be built without it, and each says why.
 */

import type {
  GameEvent,
  GameLength,
  Placement,
  RuleConfig,
  RyuukyokuReason,
  Seat,
  Wind,
  YakuId,
} from '@contracts/actions.js';
import type { EngineAction } from '@engine/state.js';

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

export type UserStatus = 'active' | 'suspended' | 'deleted';

export interface UserSettings {
  locale: 'en' | 'ja';
  yakuNaming: 'romaji' | 'kanji' | 'english';
  theme: string;
  tileSet: string;
  sound: { sfx: number; voice: number };
  oneClickDiscard: boolean;
  /** `null` = follow the OS. */
  reducedMotion: boolean | null;
}

export const DEFAULT_USER_SETTINGS: UserSettings = Object.freeze({
  locale: 'en',
  yakuNaming: 'romaji',
  theme: 'default',
  tileSet: 'traditional',
  sound: Object.freeze({ sfx: 0.8, voice: 0.8 }),
  oneClickDiscard: false,
  reducedMotion: null,
});

/**
 * **[M3 addition]** — `docs/05-realtime-protocol.md` §8 requires "10 illegal-action rejections per
 * game → disconnect and flag the account", and the moderation collection that would otherwise hold
 * the flag is `[DEFERRED]` in `docs/09-database.md`. A counter on the user is the smallest thing
 * that makes the rule enforceable and reviewable; `reports` can supersede it later.
 */
export interface UserFlags {
  illegalActionDisconnects: number;
  lastFlaggedAt: Date | null;
}

export interface UserRecord {
  id: string;
  displayName: string;
  displayNameLower: string;
  email: string | null;
  passwordHash: string | null;
  isGuest: boolean;
  avatarId: string;
  settings: UserSettings;
  /** Bumped on password change to invalidate every outstanding access JWT. */
  tokenVersion: number;
  status: UserStatus;
  flags: UserFlags;
  createdAt: Date;
  lastSeenAt: Date;
}

export interface NewUser {
  displayName: string;
  email?: string | null;
  passwordHash?: string | null;
  isGuest: boolean;
  avatarId?: string;
}

// ---------------------------------------------------------------------------
// refreshTokens
// ---------------------------------------------------------------------------

export interface RefreshTokenRecord {
  id: string;
  userId: string;
  /** sha256 of the token — the token itself is never stored. */
  tokenHash: string;
  /** Rotation family; reuse of a rotated token revokes every token in it. */
  familyId: string;
  expiresAt: Date;
  revokedAt: Date | null;
  userAgent: string;
  createdAt: Date;
}

export interface NewRefreshToken {
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
  userAgent: string;
}

// ---------------------------------------------------------------------------
// games
// ---------------------------------------------------------------------------

export type GameStatus = 'in_progress' | 'finished' | 'abandoned';

export interface GamePlayerRecord {
  /** `null` for a pure bot. */
  userId: string | null;
  /** Denormalised snapshot — what makes account deletion possible without destroying history. */
  displayName: string;
  /**
   * **[M3 addition]** Also a snapshot, for the same reason — and load-bearing for recovery: the
   * `game-start` event a replay regenerates must equal the one that was persisted, and `avatarId`
   * is part of it. Without this field a recovered game diverged on its very first event.
   */
  avatarId: string;
  isBot: boolean;
  botLevel: string | null;
  startingScore: number;
  finalScore: number | null;
  placement: 1 | 2 | 3 | 4 | null;
  /** After uma + oka, in units of 1000. */
  netScore: number | null;
  disconnects: number;
  afkTakeover: boolean;
}

export interface GameHandWinnerRecord {
  seat: Seat;
  from: Seat;
  han: number;
  fu: number;
  points: number;
  yaku: { id: YakuId; han: number }[];
  yakuman: string[];
  dora: number;
  uraDora: number;
  redDora: number;
  limitName: string | null;
}

export interface GameHandRecord {
  index: number;
  round: Wind;
  kyoku: number;
  honba: number;
  dealer: Seat;
  result: 'ron' | 'tsumo' | 'ryuukyoku';
  ryuukyokuReason?: RyuukyokuReason;
  winners?: GameHandWinnerRecord[];
  tenpaiAtDraw?: boolean[];
  scoreDeltas: number[];
  scoresAfter: number[];
  /** Discards in the hand — a cheap pace metric. */
  turns: number;
  /** **[M3 addition]** Seats that declared riichi; M5's `riichiRate` needs it and the event log is not a stats source. */
  riichi: Seat[];
  /** **[M3 addition]** Seats that made at least one open call. Same reason. */
  called: Seat[];
}

export interface GameRecord {
  id: string;
  status: GameStatus;
  config: RuleConfig;
  length: GameLength;
  seedHash: string;
  /** Written only when the status becomes `finished` — before that the seed is secret. */
  seed: string | null;
  isPrivate: boolean;
  /**
   * **[M3 addition]** — recovery has to rebuild the table under the id its clients remember
   * (`docs/05-realtime-protocol.md` §6: *"calls `table:join` with the tableId it remembers"*).
   * A game and a table are distinct entities — a table exists while it is still `waiting` — so the
   * id cannot simply be shared.
   */
  tableId: string;
  players: GamePlayerRecord[];
  hands: GameHandRecord[];
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number | null;
  ratingApplied: boolean;
  /** **[M3 addition]** Set when the game was rebuilt from its log after a restart. */
  recovered: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewGame {
  tableId: string;
  config: RuleConfig;
  length: GameLength;
  seedHash: string;
  isPrivate: boolean;
  players: Omit<
    GamePlayerRecord,
    'finalScore' | 'placement' | 'netScore' | 'disconnects' | 'afkTakeover'
  >[];
}

export interface GameFinalisation {
  gameId: string;
  seed: string;
  placements: Placement[];
  endedAt: Date;
  /** Index === seat. */
  disconnects: number[];
  /** Index === seat. */
  afkTakeover: boolean[];
}

// ---------------------------------------------------------------------------
// gameEvents
// ---------------------------------------------------------------------------

/**
 * One action as it was applied, in engine form.
 *
 * **[M3 addition]** — `docs/09-database.md` buckets only `events`, and `docs/06-backend.md` §3 says
 * recovery *"replay[s] each event log through the engine"*. Folding events back into a `GameState`
 * means writing a second state machine, which is the thing M1 declined to build (`tasks/backlog.md`
 * → "a real event folder is a second engine"). Replaying the *actions* uses the one engine that is
 * already gated against 12 009 real hands, and determinism — same seed plus same actions ⇒
 * identical state *and* identical events — makes it exact rather than approximate. The events are
 * still what a client folds and what a replay serves; the actions are what the server rebuilds
 * from, and `replayGame()` checks the two against each other.
 */
export interface LoggedAction {
  seat: Seat;
  action: EngineAction;
}

export interface GameEventBucketRecord {
  id: string;
  gameId: string;
  bucket: number;
  seqFrom: number;
  seqTo: number;
  count: number;
  /** UNREDACTED — server-side truth. Treat this collection as secret. */
  events: GameEvent[];
  actions: LoggedAction[];
  createdAt: Date;
}

/** One flush: the events and actions produced since the last one. */
export interface EventAppend {
  gameId: string;
  events: { seq: number; event: GameEvent }[];
  actions: LoggedAction[];
}

// ---------------------------------------------------------------------------
// playerStats
// ---------------------------------------------------------------------------

export type StatsScope = 'lifetime' | 'season';

export interface PlayerStatsRecord {
  userId: string;
  scope: StatsScope;
  seasonId: string | null;
  games: number;
  hanchan: number;
  tonpuusen: number;
  /** Counts of 1st…4th. */
  placements: [number, number, number, number];
  avgPlacement: number;
  totalNetScore: number;
  /** Times finished below zero. */
  busts: number;
  hands: number;
  wins: number;
  winRate: number;
  dealIns: number;
  dealInRate: number;
  tsumoWins: number;
  riichiDeclared: number;
  riichiRate: number;
  riichiWinRate: number;
  callRate: number;
  tenpaiAtDraw: number;
  drawsPlayed: number;
  avgWinPoints: number;
  avgDealInPoints: number;
  avgWinTurn: number;
  yakuCounts: Record<string, number>;
  yakumanCount: number;
  updatedAt: Date;
}

/** Everything one finished game contributes to one player's lifetime counters. */
export interface StatsDelta {
  userId: string;
  length: GameLength;
  place: 1 | 2 | 3 | 4;
  netScore: number;
  bust: boolean;
  hands: number;
  wins: number;
  dealIns: number;
  tsumoWins: number;
  riichiDeclared: number;
  riichiWins: number;
  handsWithCall: number;
  tenpaiAtDraw: number;
  drawsPlayed: number;
  winPoints: number;
  dealInPoints: number;
  /** Summed `hands[].turns` over the hands this player won — the numerator of `avgWinTurn`. */
  winTurns: number;
  yakuCounts: Record<string, number>;
  yakumanCount: number;
}

// ---------------------------------------------------------------------------
// ratings
// ---------------------------------------------------------------------------

export interface RatingRecord {
  userId: string;
  seasonId: string | null;
  rating: number;
  /** Glicko-2 deviation. */
  rd: number;
  volatility: number;
  gamesRated: number;
  updatedAt: Date;
}

/** Glicko-2's published starting point. */
export const RATING_DEFAULTS = Object.freeze({ rating: 1500, rd: 350, volatility: 0.06 });

// ---------------------------------------------------------------------------
// botProfiles
// ---------------------------------------------------------------------------

export interface BotProfileRecord {
  key: string;
  displayName: string;
  level: 'easy' | 'normal' | 'hard';
  policy: string;
  params: Record<string, unknown>;
  enabled: boolean;
}
