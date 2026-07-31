/**
 * `GameRecorder` — the write side of a live game.
 *
 * Spec: `docs/06-backend.md` §3 (*"Persistence during play"*); `docs/09-database.md` →
 * *"Write strategy"*.
 *
 * > Events are appended to an in-memory buffer and flushed to Mongo
 * > - every 2 s, **or**
 * > - immediately on `hand-end` / `game-end`, **or**
 * > - immediately on any `agari` / `ryuukyoku`.
 * >
 * > Flushes are `await`ed at hand boundaries … and fire-and-forget mid-hand.
 *
 * The buffer is per game and the flushes are serialised per game by chaining onto the last one, so
 * a 2-second timer firing while a hand-end flush is still in flight appends *after* it rather than
 * racing it into a different bucket. That chain is also what `handEnded()` awaits: "flush" means
 * "everything queued so far has landed", not "my own write has landed".
 */

import { Inject, Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';

import type { GameEvent } from '@contracts/actions.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import { deriveStatsDeltas } from '@infra/mongo/player-stats.js';
import { ratedPlayers } from '@infra/mongo/rating.js';
import { GAMES_REPOSITORY, GAME_EVENTS_REPOSITORY } from '@infra/mongo/repositories.js';
import type { GameEventsRepository, GamesRepository } from '@infra/mongo/repositories.js';
import type { GameHandRecord, LoggedAction } from '@infra/mongo/records.js';

import type { GameEndInput, GameStartInput, TablePersistence } from './table-persistence.js';

/** `docs/09-database.md`: *"One document per ~200 events."* */
export const EVENTS_PER_BUCKET = 200;
/** *"flush to the current bucket every 2 s"*. */
export const FLUSH_INTERVAL_MS = 2_000;

/** Events that must not sit in a buffer: the ones a player would lose real money over. */
const FLUSH_IMMEDIATELY: ReadonlySet<GameEvent['t']> = new Set([
  'agari',
  'ryuukyoku',
  'hand-end',
  'game-end',
]);

interface Buffer {
  events: { seq: number; event: GameEvent }[];
  actions: LoggedAction[];
  timer: NodeJS.Timeout | null;
  /** The tail of the flush chain. Awaiting it means "everything queued so far has landed". */
  inFlight: Promise<void>;
}

@Injectable()
export class GameRecorder implements TablePersistence, OnModuleDestroy {
  private readonly buffers = new Map<string, Buffer>();

  constructor(
    @Inject(GAMES_REPOSITORY) private readonly games: GamesRepository,
    @Inject(GAME_EVENTS_REPOSITORY) private readonly gameEvents: GameEventsRepository,
    private readonly logger: AppLogger,
  ) {}

  async gameStarted(input: GameStartInput): Promise<string | null> {
    const game = await this.games.create({
      tableId: input.tableId,
      config: input.config,
      length: input.length,
      seedHash: input.seedHash,
      isPrivate: input.isPrivate,
      players: input.players.map((player) => ({
        userId: player.userId,
        displayName: player.info.displayName,
        avatarId: player.info.avatarId,
        isBot: player.info.isBot,
        botLevel: player.info.botLevel,
        startingScore: input.config.startingPoints,
      })),
    });
    this.logger.forTable({ tableId: input.tableId, gameId: game.id }).info('game started');
    return game.id;
  }

  record(
    gameId: string,
    events: { seq: number; event: GameEvent }[],
    actions: LoggedAction[],
  ): void {
    const buffer = this.bufferFor(gameId);
    buffer.events.push(...events);
    buffer.actions.push(...actions);

    if (events.some((entry) => FLUSH_IMMEDIATELY.has(entry.event.t))) {
      void this.flush(gameId);
      return;
    }
    if (buffer.timer === null) {
      buffer.timer = setTimeout(() => {
        void this.flush(gameId);
      }, FLUSH_INTERVAL_MS);
      buffer.timer.unref?.();
    }
  }

  async handEnded(gameId: string, hand: GameHandRecord): Promise<void> {
    await this.flush(gameId);
    await this.games.appendHand(gameId, hand);
  }

  /**
   * Flush, then the game-end transaction.
   *
   * The stats deltas are derived from `games.hands[]` — the doc's *"computing a player's stats
   * never requires reading the event log"* — which is why this reads the game back rather than
   * accumulating counters as it goes: the same function will serve M5's recompute job, and two
   * paths that agree only by construction do not stay agreeing.
   */
  async gameEnded(gameId: string, input: GameEndInput): Promise<void> {
    await this.flush(gameId);
    const game = await this.games.findById(gameId);
    if (game === null) {
      this.logger.forContext('GameRecorder').error({ gameId }, 'game vanished before its own end');
      return;
    }

    const userIds = game.players.map((player) => player.userId);
    const deltas = deriveStatsDeltas({
      length: game.length,
      hands: game.hands,
      placements: input.placements,
      userIds,
    });
    // `null` for anything with a bot in it — open decision 5's *"never toward rating"*.
    const rated = ratedPlayers({
      length: game.length,
      placements: input.placements,
      userIds,
    });

    const applied = await this.games.finalise(
      {
        gameId,
        seed: input.seed,
        placements: input.placements,
        endedAt: new Date(),
        disconnects: input.disconnects,
        afkTakeover: input.afkTakeover,
      },
      deltas,
      rated,
    );
    this.logger
      .forTable({ tableId: game.tableId, gameId })
      .info({ applied, hands: game.hands.length }, 'game finalised');

    this.discard(gameId);
  }

  /** Everything buffered for a game has landed. Safe to call when nothing is buffered. */
  flush(gameId: string): Promise<void> {
    const buffer = this.buffers.get(gameId);
    if (buffer === undefined) return Promise.resolve();

    if (buffer.timer !== null) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    const events = buffer.events;
    const actions = buffer.actions;
    buffer.events = [];
    buffer.actions = [];
    if (events.length === 0 && actions.length === 0) return buffer.inFlight;

    // Chained, not raced: two appends to the same game must reach the tail bucket in order.
    buffer.inFlight = buffer.inFlight
      .then(() => this.gameEvents.append({ gameId, events, actions }, EVENTS_PER_BUCKET))
      .catch((error: unknown) => {
        // A lost flush costs the tail of a hand, which replay recovers. Failing the drain loop
        // over it would freeze a table that is otherwise fine.
        this.logger
          .forContext('GameRecorder')
          .error({ err: error, gameId, events: events.length }, 'event flush failed');
      });
    return buffer.inFlight;
  }

  onModuleDestroy(): Promise<void> {
    // Graceful shutdown's flush (M6 owns the 30-second cap; this is the part that belongs here).
    return Promise.all([...this.buffers.keys()].map((gameId) => this.flush(gameId))).then(
      () => undefined,
    );
  }

  private bufferFor(gameId: string): Buffer {
    const existing = this.buffers.get(gameId);
    if (existing !== undefined) return existing;
    const buffer: Buffer = { events: [], actions: [], timer: null, inFlight: Promise.resolve() };
    this.buffers.set(gameId, buffer);
    return buffer;
  }

  private discard(gameId: string): void {
    const buffer = this.buffers.get(gameId);
    if (buffer?.timer != null) clearTimeout(buffer.timer);
    this.buffers.delete(gameId);
  }
}
