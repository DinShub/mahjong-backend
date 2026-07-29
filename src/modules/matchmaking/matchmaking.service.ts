/**
 * Matchmaking.
 *
 * Spec: `docs/06-backend.md` §2 (`matchmaking`).
 *
 * > v1 is deliberately dumb: one FIFO queue per `length`.
 * > - 4 humans available → seat them, start.
 * > - Fewer than 4 after **20 s** → fill the remaining seats with bots and start.
 * > - The queue is in-memory. On restart, queued players get `lobby:cancelled` and re-queue.
 *
 * The dumbness is the feature: at launch there is no rating to match on and no population to match
 * within, so anything cleverer would be a slower queue that produced the same four players. What
 * matters is the **seam** — `docs/06-backend.md` marks rating-based matchmaking `[DEFERRED]` and
 * asks that *"the `MatchmakingService` interface takes a `MatchPolicy` so a rating bucket policy
 * drops in later without touching the queue plumbing"*. {@link MatchPolicy} is that seam, and
 * {@link FifoPolicy} is the only implementation v1 ships.
 */

import { Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import type { GameLength, PlayerInfo } from '@contracts/actions.js';
import { AppLogger } from '@infra/logging/logger.service.js';

/** One player waiting. */
export interface Ticket {
  ticketId: string;
  userId: string;
  player: PlayerInfo;
  length: GameLength;
  /** Server epoch ms, for the queue's ETA and for FIFO order. */
  queuedAt: number;
}

/**
 * The pluggable half.
 *
 * A policy sees the whole queue for one length and either names four players or declines. It never
 * mutates the queue — the service removes what the policy chose — so a buggy policy can starve the
 * queue but cannot corrupt it.
 */
export interface MatchPolicy {
  readonly name: string;
  /** Pick a table's worth of players, or `null` to keep waiting. */
  select(queue: readonly Ticket[], now: number): Ticket[] | null;
  /**
   * Whether a ticket has waited long enough to start short-handed and let bots fill in.
   * `docs/06-backend.md`: twenty seconds.
   */
  shouldBotFill(queue: readonly Ticket[], now: number): Ticket[] | null;
}

export const BOT_FILL_AFTER_MS = 20_000;
export const SEATS_PER_TABLE = 4;

/** First in, first seated. */
export class FifoPolicy implements MatchPolicy {
  readonly name = 'fifo';

  constructor(private readonly botFillAfterMs = BOT_FILL_AFTER_MS) {}

  select(queue: readonly Ticket[], _now?: number): Ticket[] | null {
    return queue.length >= SEATS_PER_TABLE ? [...queue].slice(0, SEATS_PER_TABLE) : null;
  }

  shouldBotFill(queue: readonly Ticket[], now: number): Ticket[] | null {
    const head = queue[0];
    if (head === undefined) return null;
    if (now - head.queuedAt < this.botFillAfterMs) return null;
    // Everyone waiting goes to the same table: two people who have both waited twenty seconds
    // should be seated *together* and given two bots, not given three bots each.
    return [...queue].slice(0, SEATS_PER_TABLE);
  }
}

/** What the service does once a table's worth of players is chosen. */
export type SeatHandler = (length: GameLength, tickets: readonly Ticket[]) => void;

/** How a waiting player is told where they stand, and why they stopped waiting. */
export interface MatchmakingSink {
  queueStatus(
    ticket: Ticket,
    status: { position: number; waiting: number; etaSeconds: number },
  ): void;
  cancelled(ticket: Ticket, reason: 'user' | 'server-restart' | 'timeout'): void;
}

const NULL_SINK: MatchmakingSink = Object.freeze({
  queueStatus: () => undefined,
  cancelled: () => undefined,
});

/** How often the queue is re-examined for a bot fill. Fine-grained enough for a 20 s deadline. */
export const TICK_MS = 1_000;

@Injectable()
export class MatchmakingService implements OnModuleDestroy {
  private readonly queues = new Map<GameLength, Ticket[]>([
    ['tonpuusen', []],
    ['hanchan', []],
  ]);
  private readonly byTicket = new Map<string, Ticket>();
  private policy: MatchPolicy = new FifoPolicy();
  private sink: MatchmakingSink = NULL_SINK;
  private seatHandler: SeatHandler = () => undefined;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly logger: AppLogger) {}

  /** Wired by the gateway at bootstrap, for the same cycle-avoidance reason as `TableService`. */
  attach(sink: MatchmakingSink, seatHandler: SeatHandler, policy?: MatchPolicy): void {
    this.sink = sink;
    this.seatHandler = seatHandler;
    if (policy !== undefined) this.policy = policy;
  }

  onModuleDestroy(): void {
    this.stop();
    // *"On restart, queued players get `lobby:cancelled` and re-queue."* The queue is in memory;
    // saying so is the difference between a client that re-queues and one that waits forever.
    for (const ticket of this.byTicket.values()) this.sink.cancelled(ticket, 'server-restart');
    this.byTicket.clear();
    for (const queue of this.queues.values()) queue.length = 0;
  }

  get waiting(): number {
    return this.byTicket.size;
  }

  queueFor(length: GameLength): readonly Ticket[] {
    return this.queues.get(length) ?? [];
  }

  /** Join the queue. A user already queued gets their existing ticket back, not a second one. */
  enqueue(userId: string, player: PlayerInfo, length: GameLength, now = Date.now()): Ticket {
    const existing = [...this.byTicket.values()].find((ticket) => ticket.userId === userId);
    if (existing !== undefined) return existing;

    const ticket: Ticket = { ticketId: randomUUID(), userId, player, length, queuedAt: now };
    this.queues.get(length)?.push(ticket);
    this.byTicket.set(ticket.ticketId, ticket);
    this.ensureTicking();
    this.broadcastStatus(length, now);
    this.tick(now);
    return ticket;
  }

  cancel(ticketId: string, reason: 'user' | 'timeout' = 'user'): boolean {
    const ticket = this.byTicket.get(ticketId);
    if (ticket === undefined) return false;
    this.remove(ticket);
    this.sink.cancelled(ticket, reason);
    this.broadcastStatus(ticket.length, Date.now());
    return true;
  }

  /** Drop a user from wherever they are queued — used when their socket goes away. */
  cancelForUser(userId: string): boolean {
    const ticket = [...this.byTicket.values()].find((entry) => entry.userId === userId);
    return ticket !== undefined && this.cancel(ticket.ticketId);
  }

  /**
   * Examine every queue once.
   *
   * Exposed so a test can drive it with an explicit `now` instead of waiting out twenty real
   * seconds — the interval is only there so nothing depends on a new arrival to notice that an old
   * one has waited long enough.
   */
  tick(now = Date.now()): void {
    for (const [length, queue] of this.queues) {
      if (queue.length === 0) continue;

      const full = this.policy.select(queue, now);
      if (full !== null) {
        this.seat(length, full);
        continue;
      }
      const partial = this.policy.shouldBotFill(queue, now);
      if (partial !== null && partial.length > 0) this.seat(length, partial);
    }
    if (this.byTicket.size === 0) this.stop();
  }

  private seat(length: GameLength, tickets: readonly Ticket[]): void {
    for (const ticket of tickets) this.remove(ticket);
    this.logger
      .forContext('MatchmakingService')
      .info(
        { length, humans: tickets.length, bots: SEATS_PER_TABLE - tickets.length },
        'seating a table',
      );
    this.seatHandler(length, tickets);
    this.broadcastStatus(length, Date.now());
  }

  private remove(ticket: Ticket): void {
    this.byTicket.delete(ticket.ticketId);
    const queue = this.queues.get(ticket.length);
    if (queue === undefined) return;
    const index = queue.findIndex((entry) => entry.ticketId === ticket.ticketId);
    if (index >= 0) queue.splice(index, 1);
  }

  /**
   * Tell everyone in a queue where they stand.
   *
   * The ETA is the honest one: how long until the bot-fill deadline for the player at the head,
   * because that — not a guess at how many people are about to arrive — is the time by which the
   * queue *will* have produced a table.
   */
  private broadcastStatus(length: GameLength, now: number): void {
    const queue = this.queues.get(length) ?? [];
    queue.forEach((ticket, index) => {
      const head = queue[0]?.queuedAt ?? now;
      const etaSeconds = Math.max(0, Math.ceil((head + BOT_FILL_AFTER_MS - now) / 1000));
      this.sink.queueStatus(ticket, { position: index + 1, waiting: queue.length, etaSeconds });
    });
  }

  private ensureTicking(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      this.tick();
    }, TICK_MS);
    this.timer.unref?.();
  }

  private stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
