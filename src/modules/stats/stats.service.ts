/**
 * The read side of everything M5 puts around the game.
 *
 * Spec: `docs/06-backend.md` §2 (`users`, `replays`, `stats`); `docs/09-database.md` →
 * `playerStats`, *"Retention & privacy"*.
 *
 * Everything here is a projection of stored records into the wire types of `contracts/stats.ts`.
 * No arithmetic: the rates were computed by whichever stats path wrote them, and recomputing them
 * on read is how a profile page and a nightly check come to disagree.
 *
 * The one rule this file exists to enforce is in {@link replay}, and it is the one
 * `docs/09-database.md` sets in bold: *"The replay endpoint MUST NOT serve them for a game whose
 * `status !== 'finished'`."*
 */

import { Inject, Injectable } from '@nestjs/common';

import type { GameEvent, Placement, Seat } from '@contracts/actions.js';
import { emptyStats } from '@infra/mongo/player-stats.js';
import type {
  GameHistoryPage,
  GameSummary,
  PlayerStatsView,
  ReplayHandIndex,
  ReplayLog,
  UserProfile,
} from '@contracts/stats.js';
import { GAMES_REPOSITORY, GAME_EVENTS_REPOSITORY, STATS_REPOSITORY, USERS_REPOSITORY } from '@infra/mongo/repositories.js';
import type {
  GamesRepository,
  GameEventsRepository,
  StatsRepository,
  UsersRepository,
} from '@infra/mongo/repositories.js';
import type { GameRecord, PlayerStatsRecord, UserRecord } from '@infra/mongo/records.js';

/** Why a read could not be served. The controller maps these to HTTP; nothing else does. */
export type StatsFailure = 'not-found' | 'game-not-finished';

export class StatsError extends Error {
  constructor(readonly failure: StatsFailure) {
    super(failure);
    this.name = 'StatsError';
  }
}

function toStatsView(stats: PlayerStatsRecord): PlayerStatsView {
  const { scope: _scope, seasonId: _season, updatedAt, ...rest } = stats;
  return { ...rest, updatedAt: updatedAt.toISOString() };
}

@Injectable()
export class StatsService {
  constructor(
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    @Inject(GAMES_REPOSITORY) private readonly games: GamesRepository,
    @Inject(GAME_EVENTS_REPOSITORY) private readonly gameEvents: GameEventsRepository,
    @Inject(STATS_REPOSITORY) private readonly stats: StatsRepository,
  ) {}

  /**
   * A public profile.
   *
   * A player with no finished games gets a zeroed document rather than a 404: they exist, they have
   * simply not played, and a profile page that has to distinguish "no such user" from "no games
   * yet" at the transport layer will get it wrong.
   *
   * A deleted account is a 404. `docs/09-database.md` keeps the row so other players' history
   * survives, and anonymises it; serving that row as a profile would undo the anonymisation.
   */
  async profile(userId: string): Promise<UserProfile> {
    const user = await this.users.findById(userId);
    if (user === null || user.status === 'deleted') throw new StatsError('not-found');
    const stored = await this.stats.findStats(userId);
    return {
      userId: user.id,
      displayName: user.displayName,
      avatarId: user.avatarId,
      isGuest: user.isGuest,
      createdAt: user.createdAt.toISOString(),
      stats: toStatsView(stored ?? emptyStats(userId, user.createdAt)),
    };
  }

  /** `GET /users/:id/games?cursor=` — newest first. */
  async history(userId: string, limit: number, cursor?: string): Promise<GameHistoryPage> {
    const [page, total] = await Promise.all([
      this.games.listForUser(userId, limit, cursor),
      this.games.countForUser(userId),
    ]);
    return {
      games: page.games.map((game) => this.toSummary(game, userId)),
      nextCursor: page.nextCursor,
      total,
    };
  }

  private toSummary(game: GameRecord, subjectId: string): GameSummary {
    const seatIndex = game.players.findIndex((player) => player.userId === subjectId);
    return {
      gameId: game.id,
      status: game.status,
      length: game.length,
      isPrivate: game.isPrivate,
      hands: game.hands.length,
      players: game.players.map((player, seat) => ({
        seat: seat as Seat,
        userId: player.userId,
        displayName: player.displayName,
        avatarId: player.avatarId,
        isBot: player.isBot,
        botLevel: player.botLevel,
        finalScore: player.finalScore,
        placement: player.placement,
        netScore: player.netScore,
      })),
      seat: seatIndex < 0 ? null : (seatIndex as Seat),
      seedHash: game.seedHash,
      // The commit half is public from the start; the reveal waits for the game to be over.
      seed: game.status === 'finished' ? game.seed : null,
      startedAt: game.startedAt.toISOString(),
      endedAt: game.endedAt?.toISOString() ?? null,
      durationMs: game.durationMs,
    };
  }

  /**
   * `GET /replays/:gameId` — the whole log, unredacted, for a finished game and no other.
   *
   * `docs/09-database.md`: *"**Critical:** these documents contain every player's hand. The replay
   * endpoint MUST NOT serve them for a game whose `status !== 'finished'`, and there is an explicit
   * test for that. Consider this collection 'secret' in the same way a password hash is."*
   *
   * The status check is the *first* thing that happens after the lookup, before the log is read, so
   * the refusal path never has the secret in memory at all.
   */
  async replay(gameId: string): Promise<ReplayLog> {
    const game = await this.games.findById(gameId);
    if (game === null) throw new StatsError('not-found');
    if (game.status !== 'finished') throw new StatsError('game-not-finished');
    // `seed` is written by the same transaction that sets `finished`, so this cannot be null in
    // practice; a game that reached here without one is a corrupt record, not a replayable one.
    if (game.seed === null) throw new StatsError('game-not-finished');

    const log = await this.gameEvents.readLog(gameId);
    const events = log.events.map((entry) => entry.event as GameEvent);

    return {
      gameId: game.id,
      config: game.config,
      length: game.length,
      players: game.players.map((player) => ({
        userId: player.userId,
        displayName: player.displayName,
        avatarId: player.avatarId,
        isBot: player.isBot,
        botLevel: player.botLevel as ReplayLog['players'][number]['botLevel'],
      })),
      userIds: game.players.map((player) => player.userId),
      seed: game.seed,
      seedHash: game.seedHash,
      placements: game.players.map(
        (player, seat): Placement => ({
          seat: seat as Seat,
          place: player.placement ?? ((seat + 1) as 1 | 2 | 3 | 4),
          finalScore: player.finalScore ?? player.startingScore,
          netScore: player.netScore ?? 0,
        }),
      ),
      hands: indexHands(game, events),
      events,
      startedAt: game.startedAt.toISOString(),
      endedAt: (game.endedAt ?? game.updatedAt).toISOString(),
    };
  }

  /** The caller's own profile — `GET /stats/me`. */
  meProfile(user: UserRecord): Promise<UserProfile> {
    return this.profile(user.id);
  }
}

/**
 * Map each stored hand onto its slice of the event log.
 *
 * The transport bar seeks by hand, and the client folds events, so what it needs is *where each
 * hand starts in the array it is folding*. That is derivable on the server in one pass and would
 * otherwise be re-derived on every seek.
 *
 * The boundaries come from the events themselves — every hand begins with `hand-start` — while the
 * *contents* of each entry come from `games.hands[]`, which is the summary the stats pipeline
 * already trusts. If the two disagree in length the log wins for boundaries and the extra summary
 * rows are dropped: a hand with no `hand-start` in the log is a hand the client cannot render.
 */
function indexHands(game: GameRecord, events: readonly GameEvent[]): ReplayHandIndex[] {
  const starts: number[] = [];
  for (const [index, event] of events.entries()) {
    if (event.t === 'hand-start') starts.push(index);
  }

  return starts.flatMap((start, position): ReplayHandIndex[] => {
    const hand = game.hands[position];
    if (hand === undefined) return [];
    const end = starts[position + 1] ?? events.length;
    return [
      {
        index: hand.index,
        round: hand.round,
        kyoku: hand.kyoku,
        honba: hand.honba,
        dealer: hand.dealer,
        result: hand.result,
        startEvent: start,
        endEvent: end,
        scoreDeltas: hand.scoreDeltas,
        scoresAfter: hand.scoresAfter,
        winners: (hand.winners ?? []).map((winner) => ({
          seat: winner.seat,
          han: winner.han,
          fu: winner.fu,
          points: winner.points,
          yaku: winner.yaku.map((yaku) => yaku.id),
        })),
      },
    ];
  });
}
