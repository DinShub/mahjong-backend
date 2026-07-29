import { beforeEach, describe, expect, it } from 'vitest';

import type { GameLength, PlayerInfo } from '@contracts/actions.js';
import { loadConfig } from '@infra/config/app-config.js';
import { AppLogger } from '@infra/logging/logger.service.js';

import {
  BOT_FILL_AFTER_MS,
  FifoPolicy,
  MatchmakingService,
  SEATS_PER_TABLE,
} from './matchmaking.service.js';
import type { Ticket } from './matchmaking.service.js';

const logger = new AppLogger(
  loadConfig({
    NODE_ENV: 'test',
    MONGODB_URI: 'mongodb://127.0.0.1:1/x',
    MONGODB_DB: 'x',
    JWT_ACCESS_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    CORS_ORIGINS: 'http://localhost:4200',
    SOCKET_ORIGINS: 'http://localhost:4200',
    LOG_LEVEL: 'silent',
  }),
);

function player(name: string): PlayerInfo {
  return { userId: null, displayName: name, avatarId: 'default', isBot: false, botLevel: null };
}

interface Seated {
  length: GameLength;
  tickets: Ticket[];
}

describe('MatchmakingService', () => {
  let service: MatchmakingService;
  let seated: Seated[];
  let cancelled: { ticketId: string; reason: string }[];
  let statuses: { userId: string; position: number; waiting: number; etaSeconds: number }[];

  beforeEach(() => {
    service = new MatchmakingService(logger);
    seated = [];
    cancelled = [];
    statuses = [];
    service.attach(
      {
        queueStatus: (ticket, status) => statuses.push({ userId: ticket.userId, ...status }),
        cancelled: (ticket, reason) => cancelled.push({ ticketId: ticket.ticketId, reason }),
      },
      (length, tickets) => seated.push({ length, tickets: [...tickets] }),
    );
  });

  it('seats four humans the moment the fourth arrives', () => {
    const now = 1_000;
    for (let index = 0; index < 3; index++) {
      service.enqueue(`user-${String(index)}`, player(`P${String(index)}`), 'hanchan', now);
    }
    expect(seated).toHaveLength(0);

    service.enqueue('user-3', player('P3'), 'hanchan', now);
    expect(seated).toHaveLength(1);
    expect(seated[0]?.tickets).toHaveLength(SEATS_PER_TABLE);
    // FIFO: the order they queued is the order they are seated.
    expect(seated[0]?.tickets.map((ticket) => ticket.userId)).toEqual([
      'user-0',
      'user-1',
      'user-2',
      'user-3',
    ]);
    expect(service.waiting).toBe(0);
  });

  it('keeps the two lengths apart', () => {
    const now = 1_000;
    for (let index = 0; index < 3; index++) {
      service.enqueue(`ton-${String(index)}`, player('T'), 'tonpuusen', now);
      service.enqueue(`han-${String(index)}`, player('H'), 'hanchan', now);
    }
    expect(seated).toHaveLength(0);
    expect(service.queueFor('tonpuusen')).toHaveLength(3);
    expect(service.queueFor('hanchan')).toHaveLength(3);

    service.enqueue('ton-3', player('T'), 'tonpuusen', now);
    expect(seated).toHaveLength(1);
    expect(seated[0]?.length).toBe('tonpuusen');
    expect(service.queueFor('hanchan')).toHaveLength(3);
  });

  it('fills with bots after twenty seconds, and seats everyone waiting together', () => {
    const start = 1_000;
    service.enqueue('alone-0', player('A'), 'hanchan', start);
    service.enqueue('alone-1', player('B'), 'hanchan', start + 500);

    service.tick(start + BOT_FILL_AFTER_MS - 1);
    expect(seated).toHaveLength(0);

    service.tick(start + BOT_FILL_AFTER_MS);
    expect(seated).toHaveLength(1);
    // Two people who have both waited get a table *together* with two bots, not a bot table each.
    expect(seated[0]?.tickets.map((ticket) => ticket.userId)).toEqual(['alone-0', 'alone-1']);
    expect(service.waiting).toBe(0);
  });

  it('reports position, queue size and an honest ETA', () => {
    const start = 1_000;
    service.enqueue('first', player('A'), 'hanchan', start);
    service.enqueue('second', player('B'), 'hanchan', start);

    const latest = statuses.filter((status) => status.userId === 'second').at(-1);
    expect(latest?.position).toBe(2);
    expect(latest?.waiting).toBe(2);
    // The ETA is the bot-fill deadline of the player at the head — the time by which this queue
    // will certainly have produced a table, rather than a guess about future arrivals.
    expect(latest?.etaSeconds).toBe(BOT_FILL_AFTER_MS / 1000);
  });

  it('gives a user their existing ticket rather than a second one', () => {
    const first = service.enqueue('same', player('A'), 'hanchan', 1_000);
    const again = service.enqueue('same', player('A'), 'tonpuusen', 2_000);
    expect(again.ticketId).toBe(first.ticketId);
    expect(again.length).toBe('hanchan');
    expect(service.waiting).toBe(1);
  });

  it('cancels by ticket and by user', () => {
    const ticket = service.enqueue('leaver', player('A'), 'hanchan', 1_000);
    expect(service.cancel(ticket.ticketId)).toBe(true);
    expect(service.waiting).toBe(0);
    expect(cancelled).toEqual([{ ticketId: ticket.ticketId, reason: 'user' }]);
    // Cancelling twice is not an error; the caller's goal is "not queued", and it is.
    expect(service.cancel(ticket.ticketId)).toBe(false);

    service.enqueue('dropped', player('B'), 'hanchan', 1_000);
    expect(service.cancelForUser('dropped')).toBe(true);
    expect(service.cancelForUser('nobody')).toBe(false);
  });

  it('tells everyone still queued that the server is going away', () => {
    service.enqueue('a', player('A'), 'hanchan', 1_000);
    service.enqueue('b', player('B'), 'tonpuusen', 1_000);

    service.onModuleDestroy();

    // `docs/06-backend.md` §2: *"On restart, queued players get `lobby:cancelled` and re-queue."*
    expect(cancelled.map((entry) => entry.reason)).toEqual(['server-restart', 'server-restart']);
    expect(service.waiting).toBe(0);
  });
});

describe('FifoPolicy', () => {
  const ticket = (userId: string, queuedAt: number): Ticket => ({
    ticketId: userId,
    userId,
    player: player(userId),
    length: 'hanchan',
    queuedAt,
  });

  it('declines until it has four', () => {
    const policy = new FifoPolicy();
    expect(policy.select([ticket('a', 0), ticket('b', 0)], 0)).toBeNull();
    expect(
      policy.select([ticket('a', 0), ticket('b', 0), ticket('c', 0), ticket('d', 0)], 0),
    ).toHaveLength(4);
  });

  it('takes only a table’s worth when five are waiting', () => {
    const policy = new FifoPolicy();
    const queue = ['a', 'b', 'c', 'd', 'e'].map((id) => ticket(id, 0));
    expect(policy.select(queue, 0)?.map((entry) => entry.userId)).toEqual(['a', 'b', 'c', 'd']);
    // …and the fifth stays queued for the next table.
    expect(queue).toHaveLength(5);
  });

  it('measures the wait from the head of the queue', () => {
    const policy = new FifoPolicy();
    const queue = [ticket('early', 0), ticket('late', BOT_FILL_AFTER_MS)];
    // The newcomer has waited no time, but the person in front of them has waited long enough.
    expect(policy.shouldBotFill(queue, BOT_FILL_AFTER_MS)).toHaveLength(2);
    expect(policy.shouldBotFill(queue, BOT_FILL_AFTER_MS - 1)).toBeNull();
    expect(policy.shouldBotFill([], 10_000_000)).toBeNull();
  });
});
