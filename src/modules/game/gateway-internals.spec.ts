/**
 * The gateway's two bookkeeping pieces, tested without a socket server.
 *
 * `SocketRegistry` and the rate limiters are pure state machines; the gateway itself is exercised
 * end to end by `test/game-flow.e2e.test.ts`, which is where the interesting failures live. What
 * these cover is the behaviour that is hard to provoke over a real socket — a fourth tab, a
 * hundredth action in a second, an IP reconnect-looping.
 */

import { describe, expect, it } from 'vitest';

import { RATE_LIMITS } from '@contracts/protocol.js';
import type { UserRecord } from '@infra/mongo/records.js';

import { ConnectionRateLimiter, SocketRateLimiter } from './rate-limiter.js';
import { SocketRegistry } from './socket-registry.js';
import type { RegisteredSocket } from './socket-registry.js';

class FakeSocket implements RegisteredSocket {
  readonly emitted: { event: string; args: unknown[] }[] = [];
  disconnected = false;

  constructor(readonly id: string) {}

  emit(event: string, ...args: unknown[]): boolean {
    this.emitted.push({ event, args });
    return true;
  }

  disconnect(): void {
    this.disconnected = true;
  }
}

function user(id: string): UserRecord {
  return {
    id,
    displayName: id,
    displayNameLower: id,
    email: null,
    passwordHash: null,
    isGuest: true,
    avatarId: 'guest',
    settings: {
      locale: 'en',
      yakuNaming: 'romaji',
      theme: 'default',
      tileSet: 'traditional',
      sound: { sfx: 1, voice: 1 },
      oneClickDiscard: false,
      reducedMotion: null,
    },
    tokenVersion: 0,
    status: 'active',
    flags: { illegalActionDisconnects: 0, lastFlaggedAt: null },
    createdAt: new Date(),
    lastSeenAt: new Date(),
  };
}

describe('SocketRegistry', () => {
  it('demotes older tabs and keeps them connected', () => {
    const registry = new SocketRegistry();
    const alice = user('alice');

    const first = registry.add(new FakeSocket('s1'), alice);
    expect(first.demoted).toEqual([]);
    expect(first.session.active).toBe(true);

    const second = registry.add(new FakeSocket('s2'), alice);
    // `docs/05-realtime-protocol.md` §1: newest wins, and the older one is told — not closed.
    expect(second.demoted.map((session) => session.socket.id)).toEqual(['s1']);
    expect(registry.activeFor('alice')?.socket.id).toBe('s2');
    expect(registry.forUser('alice')).toHaveLength(2);

    const third = registry.add(new FakeSocket('s3'), alice);
    // Only the one that was still active is newly demoted; s1 was already.
    expect(third.demoted.map((session) => session.socket.id)).toEqual(['s2']);
  });

  it('promotes the next-newest tab when the active one closes', () => {
    const registry = new SocketRegistry();
    registry.add(new FakeSocket('s1'), user('bob'));
    registry.add(new FakeSocket('s2'), user('bob'));

    registry.remove('s2');
    // Without this, closing the active tab would leave a user with a socket that cannot act and
    // no way to fix it short of reconnecting.
    expect(registry.activeFor('bob')?.socket.id).toBe('s1');
    expect(registry.isConnected('bob')).toBe(true);

    registry.remove('s1');
    expect(registry.isConnected('bob')).toBe(false);
    expect(registry.size).toBe(0);
  });

  it('tracks who is attached to which table, and to which seat', () => {
    const registry = new SocketRegistry();
    registry.add(new FakeSocket('a1'), user('a'));
    registry.add(new FakeSocket('b1'), user('b'));
    registry.add(new FakeSocket('spec'), user('c'));

    registry.joinTable('a1', 'table-1', 0);
    registry.joinTable('b1', 'table-1', 1);
    registry.joinTable('spec', 'table-1', null);

    expect(registry.atTable('table-1')).toHaveLength(3);
    expect(registry.seatIsAttended('table-1', 0)).toBe(true);
    expect(registry.seatIsAttended('table-1', 2)).toBe(false);

    // Joining a second table leaves the first, so a socket is never in two at once.
    registry.joinTable('a1', 'table-2', 0);
    expect(registry.atTable('table-1')).toHaveLength(2);
    expect(registry.atTable('table-2')).toHaveLength(1);

    registry.remove('b1');
    expect(registry.seatIsAttended('table-1', 1)).toBe(false);
  });

  it('keeps a seat attended while a second tab is still watching it', () => {
    const registry = new SocketRegistry();
    registry.add(new FakeSocket('tab1'), user('a'));
    registry.add(new FakeSocket('tab2'), user('a'));
    registry.joinTable('tab1', 'table-1', 0);
    registry.joinTable('tab2', 'table-1', 0);

    registry.remove('tab1');
    // Closing one of two tabs must not start the disconnect grace period.
    expect(registry.seatIsAttended('table-1', 0)).toBe(true);
    registry.remove('tab2');
    expect(registry.seatIsAttended('table-1', 0)).toBe(false);
  });
});

describe('SocketRateLimiter', () => {
  it('allows the documented burst and then throttles to the sustained rate', () => {
    const limiter = new SocketRateLimiter(0);
    for (let index = 0; index < RATE_LIMITS.gameAction.burst; index++) {
      expect(limiter.allow('game:action', 0)).toBe(true);
    }
    // 41st action in the same instant: past the burst.
    expect(limiter.allow('game:action', 0)).toBe(false);

    // A second later the bucket has refilled by 20.
    expect(limiter.allow('game:action', 1_000)).toBe(true);
  });

  it('caps stamps per interval and per hand', () => {
    const limiter = new SocketRateLimiter(0);
    expect(limiter.allow('game:stamp', 0)).toBe(true);
    // 1 per 3 s.
    expect(limiter.allow('game:stamp', 1_000)).toBe(false);
    expect(limiter.allow('game:stamp', 3_000)).toBe(true);

    let sent = 2;
    let clock = 3_000;
    while (sent < RATE_LIMITS.gameStamp.perHand) {
      clock += 3_000;
      if (limiter.allow('game:stamp', clock)) sent += 1;
    }
    // The per-hand ceiling holds however long you wait.
    expect(limiter.allow('game:stamp', clock + 3_600_000)).toBe(false);
    limiter.handStarted();
    expect(limiter.allow('game:stamp', clock + 3_600_000)).toBe(true);
  });

  it('limits resyncs to one every two seconds', () => {
    const limiter = new SocketRateLimiter(0);
    expect(limiter.allow('game:resync', 0)).toBe(true);
    expect(limiter.allow('game:resync', 500)).toBe(false);
    expect(limiter.allow('game:resync', 2_000)).toBe(true);
  });
});

describe('ConnectionRateLimiter', () => {
  it('allows 30 a minute per address, and keeps addresses apart', () => {
    const limiter = new ConnectionRateLimiter();
    for (let index = 0; index < RATE_LIMITS.connectionsPerMinutePerIp; index++) {
      expect(limiter.allow('10.0.0.1', 0)).toBe(true);
    }
    expect(limiter.allow('10.0.0.1', 0)).toBe(false);
    // A different client behind a different address is unaffected.
    expect(limiter.allow('10.0.0.2', 0)).toBe(true);
    // Two seconds refills one token.
    expect(limiter.allow('10.0.0.1', 2_000)).toBe(true);
  });
});
