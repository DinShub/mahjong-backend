/**
 * Deterministic PRNG for wall generation.
 *
 * Spec: `docs/03-domain-model.md` §7.
 *
 * xoshiro256** seeded from SHA-256 of the seed string. Every arithmetic step is done in `BigInt`
 * masked to 64 bits, so the output is bit-identical on every platform and every Node build —
 * `Number` arithmetic would silently lose the low bits of a 64-bit multiply and make walls
 * unverifiable across machines. The shuffle runs once per hand, so the BigInt cost is irrelevant.
 */

import { createHash } from 'node:crypto';

const MASK64 = (1n << 64n) - 1n;

function rotl(x: bigint, k: bigint): bigint {
  return ((x << k) | (x >> (64n - k))) & MASK64;
}

/**
 * xoshiro256** — https://prng.di.unimi.it/xoshiro256starstar.c
 *
 * The state is four 64-bit words. A zero state is degenerate (the generator would emit only
 * zeroes), so {@link seedState} rejects it; with a SHA-256 seed it is unreachable in practice.
 */
export class Xoshiro256ss {
  private s0: bigint;
  private s1: bigint;
  private s2: bigint;
  private s3: bigint;

  constructor(state: readonly [bigint, bigint, bigint, bigint]) {
    if (state.every((word) => word === 0n)) {
      throw new RangeError('xoshiro256** state must not be all zero');
    }
    this.s0 = state[0] & MASK64;
    this.s1 = state[1] & MASK64;
    this.s2 = state[2] & MASK64;
    this.s3 = state[3] & MASK64;
  }

  /** The next 64-bit output. */
  next(): bigint {
    const result = (rotl((this.s1 * 5n) & MASK64, 7n) * 9n) & MASK64;

    const t = (this.s1 << 17n) & MASK64;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 45n);

    return result;
  }

  /**
   * A uniform integer in `[0, bound)`.
   *
   * Rejection-sampled rather than `next() % bound`: modulo would bias the low values, and while the
   * bias is ~2^-58 for a 136-tile shuffle, "the shuffle is provably uniform" is the whole point of
   * publishing the seed.
   */
  nextBelow(bound: number): number {
    if (!Number.isInteger(bound) || bound <= 0) {
      throw new RangeError(`Bound must be a positive integer: ${String(bound)}`);
    }
    const n = BigInt(bound);
    // Largest multiple of n that fits in 64 bits; anything at or above it would skew the result.
    const limit = ((1n << 64n) / n) * n;
    for (;;) {
      const value = this.next();
      if (value < limit) return Number(value % n);
    }
  }
}

/**
 * SHA-256 of `seed` split into four big-endian 64-bit words.
 *
 * Big-endian, and in hash-byte order, so the mapping is readable straight off a hex digest — a
 * verifier reimplementing this in another language has one obvious choice to make and it is
 * the one we made.
 */
export function seedState(seed: string): [bigint, bigint, bigint, bigint] {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  const words: bigint[] = [];
  for (let i = 0; i < 4; i++) {
    words.push(digest.readBigUInt64BE(i * 8));
  }
  return words as [bigint, bigint, bigint, bigint];
}

/** A generator for `seed`. Same string in, same stream out, on every platform. */
export function prng(seed: string): Xoshiro256ss {
  return new Xoshiro256ss(seedState(seed));
}

/**
 * Fisher–Yates, descending, on a copy of `items`.
 *
 * Descending order (`i` from `n-1` down to `1`, swapping with `nextBelow(i + 1)`) is the standard
 * unbiased form; the ascending "inside-out" variant consumes the stream differently and would
 * produce a different wall for the same seed, so it is fixed here as part of the protocol.
 */
export function shuffle<T>(items: readonly T[], rng: Xoshiro256ss): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.nextBelow(i + 1);
    const a = out[i] as T;
    const b = out[j] as T;
    out[i] = b;
    out[j] = a;
  }
  return out;
}

/** `sha256(seed)` as lowercase hex — the value published at `game-start`. */
export function seedHash(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}
