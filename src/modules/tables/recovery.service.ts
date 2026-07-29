/**
 * Crash recovery.
 *
 * Spec: `docs/06-backend.md` §3 — *"query `games` where `status: 'in_progress'` and `updatedAt`
 * within 24 h, replay each event log through the engine, reconstruct the `Table`, mark it
 * `recovered`. Games that fail to replay are marked `abandoned` and excluded from stats."*
 *
 * The order matters and is the opposite of the obvious one: **replay first, adopt second.** A table
 * is only registered with `TableService` — where a reconnecting client can find it — once its
 * entire log has been replayed and checked against the persisted events. A half-rebuilt table that
 * a player can join is worse than no table at all, because the first thing they would do is act on
 * it.
 *
 * Recovery is best-effort by design. A game that cannot be replayed is `abandoned`, not retried:
 * the alternative is a boot loop, and `docs/09-database.md` already excludes abandoned games from
 * stats so nobody's record is damaged by it.
 */

import { Inject, Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';

import type { GameEvent, PlayerInfo, Seat } from '@contracts/actions.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import { GAMES_REPOSITORY, GAME_EVENTS_REPOSITORY } from '@infra/mongo/repositories.js';
import type { GameEventsRepository, GamesRepository } from '@infra/mongo/repositories.js';
import type { GameRecord } from '@infra/mongo/records.js';

import { eventsAgree, replayGame } from './replay.js';
import { TableService } from './table.service.js';
import type { TableSeatInit } from './table.js';

/** `docs/06-backend.md` §3: games older than this are not worth resuming — nobody is waiting. */
export const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface RecoveryReport {
  examined: number;
  recovered: number;
  abandoned: number;
  /** Already over when the process died: finalised rather than resumed. */
  completed: number;
}

@Injectable()
export class RecoveryService implements OnApplicationBootstrap {
  constructor(
    @Inject(GAMES_REPOSITORY) private readonly games: GamesRepository,
    @Inject(GAME_EVENTS_REPOSITORY) private readonly gameEvents: GameEventsRepository,
    private readonly tables: TableService,
    private readonly logger: AppLogger,
  ) {}

  /**
   * Runs after the whole application is up, not on module init: recovery needs `TableService`
   * wired to the gateway, and a table adopted before the sockets exist has nowhere to send its
   * first event.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const report = await this.recoverAll();
      if (report.examined > 0) {
        this.logger.forContext('RecoveryService').info({ ...report }, 'crash recovery finished');
      }
    } catch (error) {
      // Never block a boot on recovery: the instance is more useful serving new games than not
      // starting at all, and the logs are still there for the next attempt.
      this.logger.forContext('RecoveryService').error({ err: error }, 'crash recovery failed');
    }
  }

  async recoverAll(now = new Date()): Promise<RecoveryReport> {
    const since = new Date(now.getTime() - RECOVERY_WINDOW_MS);
    const candidates = await this.games.findRecoverable(since);
    const report: RecoveryReport = {
      examined: candidates.length,
      recovered: 0,
      abandoned: 0,
      completed: 0,
    };

    for (const game of candidates) {
      const outcome = await this.recoverOne(game);
      report[outcome] += 1;
    }
    return report;
  }

  private async recoverOne(game: GameRecord): Promise<'recovered' | 'abandoned' | 'completed'> {
    const log = this.logger.forTable({ tableId: game.tableId, gameId: game.id });
    const { events: persisted, actions } = await this.gameEvents.readLog(game.id);

    const seed = seedFromLog(persisted);
    if (seed === null) {
      log.warn('no seed in the event log; abandoning');
      await this.games.markAbandoned(game.id, new Date());
      return 'abandoned';
    }

    const players = game.players.map(toPlayerInfo);
    const replay = replayGame({ seed, config: game.config, players, actions });
    if (replay.error !== null) {
      log.error({ reason: replay.error, actions: actions.length }, 'replay failed; abandoning');
      await this.games.markAbandoned(game.id, new Date());
      return 'abandoned';
    }

    // The events are the check on the actions. If they disagree, the log describes a game this
    // engine does not produce, and resuming it would hand players a position they never reached.
    const agreement = eventsAgree(
      replay.events,
      persisted.map((entry) => entry.event),
    );
    if (!agreement.agrees) {
      log.error(
        {
          divergedAt: agreement.divergedAt,
          replayed: replay.events.length,
          stored: persisted.length,
        },
        'replayed events diverge from the log; abandoning',
      );
      await this.games.markAbandoned(game.id, new Date());
      return 'abandoned';
    }

    // The table comes back under the id its clients remember — `docs/05-realtime-protocol.md` §6,
    // *"calls `table:join` with the tableId it remembers"* — which is why `games.tableId` is
    // persisted at all.
    const rebuilt = this.tables.createRecovered({
      tableId: game.tableId,
      length: game.length,
      config: game.config,
      isPrivate: game.isPrivate,
      seed,
      seats: game.players.map((player, index) =>
        toSeatInit(index as Seat, player, players[index]!),
      ),
    });

    if (replay.state.gameOver) {
      // It finished; the process died before the transaction. Finalising is idempotent
      // (`ratingApplied`), so this is safe whether or not the original attempt got through.
      log.info('recovered game was already over; finalising');
      rebuilt.restore({
        state: replay.state,
        seq: replay.events.length,
        gameId: game.id,
        handEvents: replay.handEvents,
      });
      this.tables.dispose(rebuilt.id);
      await this.games.markRecovered(game.id, new Date());
      return 'completed';
    }

    rebuilt.restore({
      state: replay.state,
      seq: replay.events.length,
      gameId: game.id,
      handEvents: replay.handEvents,
    });
    this.tables.adopt(rebuilt);
    await this.games.markRecovered(game.id, new Date());
    log.info(
      { actions: actions.length, seq: replay.events.length, hand: replay.state.handIndex },
      'table recovered',
    );
    return 'recovered';
  }
}

/**
 * The seed, from the `game-start` event.
 *
 * `games.seed` is deliberately `null` until a game finishes (`docs/09-database.md`), so recovery
 * cannot read it there. `gameEvents` holds the unredacted truth and is already treated as secret
 * "in the same way a password hash is" — which is exactly where the seed belongs.
 */
function seedFromLog(entries: readonly { seq: number; event: unknown }[]): string | null {
  for (const entry of entries) {
    const event = entry.event as Partial<GameEvent> & { seed?: unknown };
    if (event.t === 'game-start' && typeof event.seed === 'string') return event.seed;
  }
  return null;
}

function toPlayerInfo(player: GameRecord['players'][number]): PlayerInfo {
  return {
    userId: player.userId,
    displayName: player.displayName,
    avatarId: player.avatarId,
    isBot: player.isBot,
    botLevel: (player.botLevel ?? null) as PlayerInfo['botLevel'],
  };
}

function toSeatInit(
  seat: Seat,
  player: GameRecord['players'][number],
  info: PlayerInfo,
): TableSeatInit {
  return {
    seat,
    config: player.isBot
      ? {
          fill: 'bot',
          botLevel: (player.botLevel ?? 'normal') as NonNullable<PlayerInfo['botLevel']>,
        }
      : { fill: 'open' },
    userId: player.userId,
    player: info,
  };
}
