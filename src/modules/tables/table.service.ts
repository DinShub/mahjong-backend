/**
 * `TableService` — the only place a `Table` is constructed or disposed.
 *
 * Spec: `docs/06-backend.md` §2 (`tables`) — *"`TableService` holds `Map<tableId, Table>` and is
 * the only place a `Table` is constructed or disposed. Table disposal happens on game end + 60 s
 * (to let clients fetch results) or on the last participant leaving a `waiting` table."*
 *
 * It also owns the two things a table cannot own for itself: the **seed**, which must be
 * unpredictable and is never handed to a client until the game ends, and the invite code, which
 * has to be unique across live tables.
 */

import { Inject, Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';

import { SEATS } from '@contracts/actions.js';
import type { BotLevel, GameLength, PlayerInfo, RuleConfig, Seat } from '@contracts/actions.js';
import type { SeatConfig } from '@contracts/views.js';
import { APP_CONFIG } from '@infra/config/app-config.js';
import type { AppConfig, BotPacingProfile } from '@infra/config/app-config.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import { newObjectId } from '@infra/mongo/object-id.js';
import {
  DEFAULT_PACING,
  INSTANT_PACING,
  botPlayerInfoFor,
  createDefaultRegistry,
  profileForLevel,
} from '@modules/bots/index.js';
import type { BotRegistry, PacingConfig, SeatTransport } from '@modules/bots/index.js';

import { Table } from './table.js';
import type { TableSeatInit } from './table.js';
import { NULL_PERSISTENCE } from './table-persistence.js';
import type { TablePersistence } from './table-persistence.js';
import { NULL_SINK } from './table-sink.js';
import type { TableSink } from './table-sink.js';

/** Grace after a game ends, so a client can still fetch the results screen. */
export const DISPOSAL_DELAY_MS = 60_000;

/** Ambiguous characters are left out: an invite code gets read aloud and typed by hand. */
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const INVITE_LENGTH = 6;

/**
 * The configured bot pacing profile, resolved to the delays a `Table` hands its bot seats.
 *
 * `Table` has always accepted `botPacing` and its own comment said tests should pass
 * `INSTANT_PACING` — but nothing between the environment and the constructor carried it, so a test
 * that went through the gateway got the shipped 400–1200 ms whatever it asked for. A `tonpuusen`
 * against three bots takes ~200 s that way, which is a test that mostly measures `setTimeout`.
 *
 * A `Record` rather than a ternary: a third profile then fails to compile here instead of silently
 * resolving to `human`.
 */
const PACING_BY_PROFILE: Readonly<Record<BotPacingProfile, PacingConfig>> = Object.freeze({
  human: DEFAULT_PACING,
  instant: INSTANT_PACING,
});

export interface CreateTableInput {
  length: GameLength;
  isPrivate: boolean;
  /** Index === seat. */
  seats: SeatConfig[];
  /** The creator, who takes the first non-locked seat and becomes the host. */
  host: { userId: string; player: PlayerInfo } | null;
}

/**
 * What the gateway plugs into a table. Kept as one object so `TableService` does not have to know
 * what a socket is — a test passes a recorder and gets the same behaviour.
 */
export interface TableWiring {
  sink: TableSink;
  transportFor: (tableId: string, seat: Seat, userId: string) => SeatTransport;
}

@Injectable()
export class TableService implements OnModuleDestroy {
  private readonly tables = new Map<string, Table>();
  private readonly byInviteCode = new Map<string, string>();
  private readonly disposalTimers = new Map<string, NodeJS.Timeout>();
  private readonly registry: BotRegistry;
  private wiring: TableWiring = {
    sink: NULL_SINK,
    transportFor: () => ({ sendPrompt: () => undefined, sendEvent: () => undefined }),
  };
  private persistence: TablePersistence = NULL_PERSISTENCE;

  /**
   * A sink that resolves `this.wiring.sink` on every call rather than capturing it.
   *
   * `onApplicationBootstrap` hooks run in module registration order, and `TablesModule` is
   * registered before `GameModule` — so `RecoveryService` rebuilds its tables *before* the gateway
   * has called {@link TableService.attach}. A table built with the sink resolved eagerly would
   * therefore hold the null one for the rest of its life, and a recovered game would emit prompts
   * (whose transport is a closure) but no events at all. It did, and this is why it does not.
   */
  private readonly lateSink: TableSink = {
    tableState: (tableId, state) => {
      this.wiring.sink.tableState(tableId, state);
    },
    started: (tableId, payload) => {
      this.wiring.sink.started(tableId, payload);
    },
    event: (tableId, message) => {
      this.wiring.sink.event(tableId, message);
    },
    waits: (tableId, seat, payload) => {
      this.wiring.sink.waits(tableId, seat, payload);
    },
    promptCancelled: (tableId, seat, payload) => {
      this.wiring.sink.promptCancelled(tableId, seat, payload);
    },
    ended: (tableId, payload) => {
      this.wiring.sink.ended(tableId, payload);
    },
    connection: (tableId, kind, payload) => {
      this.wiring.sink.connection(tableId, kind, payload);
    },
    afk: (tableId, payload) => {
      this.wiring.sink.afk(tableId, payload);
    },
    frozen: (tableId, reason) => {
      this.wiring.sink.frozen(tableId, reason);
    },
  };

  /** Same reasoning as {@link TableService.lateSink}: resolve the writer at call time. */
  private readonly latePersistence: TablePersistence = {
    gameStarted: (input) => this.persistence.gameStarted(input),
    record: (gameId, events, actions) => {
      this.persistence.record(gameId, events, actions);
    },
    handEnded: (gameId, hand) => this.persistence.handEnded(gameId, hand),
    gameEnded: (gameId, input) => this.persistence.gameEnded(gameId, input),
  };

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: AppLogger,
  ) {
    // One registry for the process, handed to every table — `docs/02-architecture.md` §6 rules out
    // module-level mutable state, and a registry is mutable by definition.
    this.registry = createDefaultRegistry();
  }

  /**
   * Late-bind the transport.
   *
   * The gateway needs `TableService` (to route actions) and `TableService` needs the gateway (to
   * deliver events); injecting both ways is a cycle Nest will refuse. The gateway calls this once
   * at bootstrap, which is the smaller of the two evils and keeps the direction of the dependency
   * honest: tables do not know about sockets.
   */
  attach(wiring: TableWiring, persistence?: TablePersistence): void {
    this.wiring = wiring;
    if (persistence !== undefined) this.persistence = persistence;
  }

  get activeCount(): number {
    return this.tables.size;
  }

  get(tableId: string): Table | undefined {
    return this.tables.get(tableId);
  }

  byInvite(code: string): Table | undefined {
    const tableId = this.byInviteCode.get(code.toUpperCase());
    return tableId === undefined ? undefined : this.tables.get(tableId);
  }

  /** Every table a user is seated at. Used for the `ALREADY_IN_GAME` check and reconnect. */
  tablesFor(userId: string): Table[] {
    return [...this.tables.values()].filter((table) => table.seatOf(userId) !== null);
  }

  /** The live table a user should be sent back to on connect, if any. */
  activeTableFor(userId: string): Table | undefined {
    return this.tablesFor(userId).find(
      (table) => table.currentStatus === 'waiting' || table.currentStatus === 'in_progress',
    );
  }

  create(input: CreateTableInput): Table {
    const tableId = newObjectId();
    const inviteCode = input.isPrivate ? this.allocateInviteCode() : null;

    const seats: TableSeatInit[] = SEATS.map((seat) => {
      const config = input.seats[seat] ?? { fill: 'open' };
      if (config.fill === 'bot') return this.botSeat(seat, config.botLevel);
      return { seat, config, userId: null, player: this.placeholder(seat) };
    });

    // The host takes the first seat they can. Doing it here rather than making the client name a
    // seat means a create-and-join is one round trip and cannot half-fail.
    if (input.host !== null) {
      const target = seats.find((seat) => seat.config.fill === 'open' && seat.userId === null);
      if (target !== undefined) {
        target.userId = input.host.userId;
        target.player = input.host.player;
      }
    }

    const table = this.build({
      tableId,
      length: input.length,
      isPrivate: input.isPrivate,
      inviteCode,
      hostUserId: input.host?.userId ?? null,
      seats,
      // 32 bytes from a CSPRNG. It must be unguessable *during* the game: with it a client could
      // rebuild every wall, which is why `project()` strips it and `game:ended` is the first time
      // anyone else sees it (`docs/05-realtime-protocol.md` §4).
      seed: randomBytes(32).toString('base64url'),
    });

    this.tables.set(tableId, table);
    if (inviteCode !== null) this.byInviteCode.set(inviteCode, tableId);
    this.logger.forTable({ tableId }).info({ length: input.length }, 'table created');
    return table;
  }

  /**
   * Build a table that already exists — same id, same seed, same seats.
   *
   * Deliberately **not** registered: `RecoveryService` replays a whole log into it first, and a
   * half-rebuilt table that a reconnecting client can find is worse than no table, because the
   * first thing they would do is act on it. {@link adopt} is the second half.
   */
  createRecovered(input: {
    tableId: string;
    length: GameLength;
    config: RuleConfig;
    isPrivate: boolean;
    seed: string;
    seats: TableSeatInit[];
  }): Table {
    return this.build({ ...input, inviteCode: null, hostUserId: null });
  }

  /** Register a table that {@link createRecovered} built and recovery has finished restoring. */
  adopt(table: Table): void {
    this.tables.set(table.id, table);
    if (table.inviteCode !== null) this.byInviteCode.set(table.inviteCode, table.id);
  }

  private build(input: {
    tableId: string;
    length: GameLength;
    config?: RuleConfig;
    isPrivate: boolean;
    inviteCode: string | null;
    hostUserId: string | null;
    seats: TableSeatInit[];
    seed: string;
  }): Table {
    const table: Table = new Table({
      ...input,
      clock: {
        baseSeconds: this.config.clock.turnBaseSeconds,
        bankSeconds: this.config.clock.turnBankSeconds,
      },
      disconnectGraceSeconds: this.config.clock.disconnectGraceSeconds,
      botPacing: PACING_BY_PROFILE[this.config.bots.pacing],
      registry: this.registry,
      sink: this.lateSink,
      persistence: this.latePersistence,
      transportFor: (seat, userId) => this.wiring.transportFor(input.tableId, seat, userId),
      log: (level, message, detail) => {
        const gameId = table.currentGameId;
        this.logger
          .forTable({ tableId: input.tableId, ...(gameId === null ? {} : { gameId }) })
          [level]({ ...detail }, message);
      },
    });
    return table;
  }

  /** Seat a user at an open seat. Returns the seat, or `null` when the table is full. */
  seatUser(table: Table, userId: string, player: PlayerInfo): Seat | null {
    const existing = table.seatOf(userId);
    if (existing !== null) return existing;
    return table.claimSeat(userId, player);
  }

  /** `table:setSeat` — the host swapping an open seat for a bot, or back. */
  configureSeat(table: Table, seat: Seat, config: SeatConfig): boolean {
    return table.configureSeat(seat, config, (index, level) => this.botSeat(index, level));
  }

  /**
   * Fill every unclaimed seat with a bot and start.
   *
   * `docs/05-realtime-protocol.md` §3: *"`table:start` — host only; empty seats become bots"*, and
   * matchmaking's 20-second timeout ends the same way.
   */
  start(table: Table): void {
    table.fillEmptySeatsWithBots((seat, level) => this.botSeat(seat, level));
    table.enqueue({ kind: 'start' });
  }

  /**
   * Schedule disposal.
   *
   * A finished table lives another sixty seconds so a client can still ask it for the results, and
   * a `waiting` table dies as soon as the last human walks away — an empty lobby with three bots in
   * it is not a table anyone is coming back to.
   */
  scheduleDisposal(tableId: string, delayMs = DISPOSAL_DELAY_MS): void {
    if (this.disposalTimers.has(tableId)) return;
    const timer = setTimeout(() => {
      this.dispose(tableId);
    }, delayMs);
    timer.unref?.();
    this.disposalTimers.set(tableId, timer);
  }

  dispose(tableId: string): void {
    const timer = this.disposalTimers.get(tableId);
    if (timer !== undefined) clearTimeout(timer);
    this.disposalTimers.delete(tableId);

    const table = this.tables.get(tableId);
    if (table === undefined) return;
    table.dispose();
    this.tables.delete(tableId);
    if (table.inviteCode !== null) this.byInviteCode.delete(table.inviteCode);
    this.logger.forTable({ tableId }).info('table disposed');
  }

  onModuleDestroy(): void {
    for (const timer of this.disposalTimers.values()) clearTimeout(timer);
    this.disposalTimers.clear();
    for (const table of this.tables.values()) table.dispose();
    this.tables.clear();
    this.byInviteCode.clear();
  }

  private botSeat(seat: Seat, level: BotLevel | undefined): TableSeatInit {
    const resolved = level ?? this.config.bots.defaultLevel;
    const profile = profileForLevel(resolved);
    return {
      seat,
      config: { fill: 'bot', botLevel: resolved },
      userId: null,
      player: botPlayerInfoFor(profile, seat),
    };
  }

  /** A seat nobody has taken yet. Replaced the moment someone sits down. */
  private placeholder(seat: Seat): PlayerInfo {
    return {
      userId: null,
      displayName: `Seat ${String(seat + 1)}`,
      avatarId: 'default',
      isBot: false,
      botLevel: null,
    };
  }

  private allocateInviteCode(): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const code = Array.from(
        { length: INVITE_LENGTH },
        () => INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)]!,
      ).join('');
      if (!this.byInviteCode.has(code)) return code;
    }
    throw new Error('could not allocate a unique invite code');
  }
}
