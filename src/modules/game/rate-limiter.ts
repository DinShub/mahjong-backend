/**
 * Per-socket rate limiting.
 *
 * Spec: `docs/05-realtime-protocol.md` §8, whose numbers live in `contracts/protocol.ts` as
 * `RATE_LIMITS` so both sides read the same table.
 *
 * | Rule | Limit |
 * |------|-------|
 * | `game:action` | 20/s per socket, burst 40 |
 * | `game:stamp` | 1 per 3 s, 10 per hand |
 * | `game:resync` | 1 per 2 s |
 * | Illegal-action rejections | 10 per game → disconnect and flag the account |
 *
 * A token bucket rather than a fixed window: the documented limits are *"20/s, burst 40"*, which is
 * a bucket in two numbers — capacity 40, refill 20 per second. A fixed window would either allow 40
 * in a millisecond at the boundary or refuse a legitimate burst, and the point of the burst
 * allowance is that a human clicking through a call window genuinely does send several actions at
 * once.
 *
 * *"Exceeding a limit closes the socket with `RATE_LIMITED`; the client shows a 'connection
 * throttled' state rather than reconnect-looping."*
 */

import { RATE_LIMITS } from '@contracts/protocol.js';

class TokenBucket {
  private tokens: number;
  private updatedAt: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    now: number,
  ) {
    this.tokens = capacity;
    this.updatedAt = now;
  }

  take(now: number): boolean {
    this.tokens = Math.min(
      this.capacity,
      this.tokens + ((now - this.updatedAt) / 1000) * this.refillPerSecond,
    );
    this.updatedAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export type LimitedEvent = 'game:action' | 'game:stamp' | 'game:resync';

/**
 * The limits for one socket.
 *
 * Per socket, not per user: a user with two tabs open is explicitly allowed
 * (`docs/05-realtime-protocol.md` §1), and the second tab is read-only anyway, so the thing worth
 * bounding is what one connection can push.
 */
export class SocketRateLimiter {
  private readonly buckets: Record<LimitedEvent, TokenBucket>;
  /** `game:stamp` is also capped per hand, which a bucket cannot express. */
  private stampsThisHand = 0;

  constructor(now: number = Date.now()) {
    this.buckets = {
      'game:action': new TokenBucket(
        RATE_LIMITS.gameAction.burst,
        RATE_LIMITS.gameAction.perSecond,
        now,
      ),
      'game:stamp': new TokenBucket(
        RATE_LIMITS.gameStamp.count,
        RATE_LIMITS.gameStamp.count / RATE_LIMITS.gameStamp.perSeconds,
        now,
      ),
      'game:resync': new TokenBucket(
        RATE_LIMITS.gameResync.count,
        RATE_LIMITS.gameResync.count / RATE_LIMITS.gameResync.perSeconds,
        now,
      ),
    };
  }

  /** `true` if the event is within its limit. A `false` closes the socket. */
  allow(event: LimitedEvent, now: number = Date.now()): boolean {
    if (event === 'game:stamp') {
      if (this.stampsThisHand >= RATE_LIMITS.gameStamp.perHand) return false;
      if (!this.buckets['game:stamp'].take(now)) return false;
      this.stampsThisHand += 1;
      return true;
    }
    return this.buckets[event].take(now);
  }

  /** The per-hand stamp allowance resets with the hand. */
  handStarted(): void {
    this.stampsThisHand = 0;
  }
}

/**
 * Connection attempts per IP: *"30/min per IP"*.
 *
 * Separate from {@link SocketRateLimiter} because it is consulted *before* a socket exists, which
 * is exactly the case the limit is for — a client that reconnect-loops never gets far enough to
 * have a per-socket bucket.
 */
export class ConnectionRateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private lastSweep = 0;

  allow(ip: string, now: number = Date.now()): boolean {
    this.sweep(now);
    let bucket = this.buckets.get(ip);
    if (bucket === undefined) {
      bucket = new TokenBucket(
        RATE_LIMITS.connectionsPerMinutePerIp,
        RATE_LIMITS.connectionsPerMinutePerIp / 60,
        now,
      );
      this.buckets.set(ip, bucket);
    }
    return bucket.take(now);
  }

  /**
   * Drop everything periodically.
   *
   * A per-IP map is unbounded by construction, and behind a mobile carrier's NAT the key space is
   * large. Clearing wholesale rather than expiring individually loses nothing that matters: a
   * bucket that has been idle for five minutes has refilled to capacity anyway, so recreating it is
   * the same as keeping it.
   */
  private sweep(now: number): void {
    if (now - this.lastSweep < 300_000) return;
    this.lastSweep = now;
    this.buckets.clear();
  }
}
