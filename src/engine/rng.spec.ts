import { describe, expect, it } from 'vitest';

import { TILE_COUNT } from '@contracts/tiles.js';

import { Xoshiro256ss, prng, seedHash, seedState, shuffle } from './rng.js';

describe('Xoshiro256ss', () => {
  /**
   * Reference output of the published xoshiro256** for the state `(1, 2, 3, 4)`, computed from the
   * algorithm in C. Pinning it here is what makes "deterministic across platforms" checkable rather
   * than asserted — if a refactor changes the stream, every wall ever dealt becomes unverifiable.
   */
  it('reproduces the reference stream for a known state', () => {
    const rng = new Xoshiro256ss([1n, 2n, 3n, 4n]);
    const got = [rng.next(), rng.next(), rng.next(), rng.next(), rng.next()];
    expect(got.map(String)).toEqual([
      '11520',
      '0',
      '1509978240',
      '1215971899390074240',
      '1216172134540287360',
    ]);
  });

  it('stays inside 64 bits', () => {
    const rng = prng('bounds');
    for (let i = 0; i < 200; i++) {
      const value = rng.next();
      expect(value >= 0n).toBe(true);
      expect(value < 1n << 64n).toBe(true);
    }
  });

  it('rejects the degenerate all-zero state', () => {
    expect(() => new Xoshiro256ss([0n, 0n, 0n, 0n])).toThrow(RangeError);
  });

  it('rejects a non-positive bound', () => {
    const rng = prng('bounds');
    expect(() => rng.nextBelow(0)).toThrow(RangeError);
    expect(() => rng.nextBelow(-1)).toThrow(RangeError);
    expect(() => rng.nextBelow(1.5)).toThrow(RangeError);
  });

  it('produces values in range and reasonably uniformly', () => {
    const rng = prng('uniform');
    const buckets = new Array<number>(6).fill(0);
    const draws = 60_000;
    for (let i = 0; i < draws; i++) {
      const value = rng.nextBelow(6);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(6);
      buckets[value]!++;
    }
    // ±5% of the expected 10 000 per bucket — loose enough never to flake, tight enough to catch
    // a modulo-bias or off-by-one in the rejection loop.
    for (const count of buckets) {
      expect(count).toBeGreaterThan((draws / 6) * 0.95);
      expect(count).toBeLessThan((draws / 6) * 1.05);
    }
  });
});

describe('seeding', () => {
  it('derives four words from the sha256 digest', () => {
    const state = seedState('abc');
    // sha256("abc") = ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 96177a9c b410ff61 f20015ad
    expect(state.map((w) => w.toString(16).padStart(16, '0'))).toEqual([
      'ba7816bf8f01cfea',
      '414140de5dae2223',
      'b00361a396177a9c',
      'b410ff61f20015ad',
    ]);
  });

  it('publishes the same digest as seedHash', () => {
    expect(seedHash('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('shuffle', () => {
  const identity = Array.from({ length: TILE_COUNT }, (_unused, i) => i);

  it('is a permutation', () => {
    const out = shuffle(identity, prng('perm'));
    expect(out).toHaveLength(TILE_COUNT);
    expect([...out].sort((a, b) => a - b)).toEqual(identity);
  });

  it('does not mutate its input', () => {
    const input = identity.slice();
    shuffle(input, prng('nomutate'));
    expect(input).toEqual(identity);
  });

  it('is deterministic for a seed and different across seeds', () => {
    expect(shuffle(identity, prng('same'))).toEqual(shuffle(identity, prng('same')));
    expect(shuffle(identity, prng('a'))).not.toEqual(shuffle(identity, prng('b')));
  });

  it('pins the wall for a known seed', () => {
    // The commit-reveal scheme is worthless if this changes silently: a client re-deriving the
    // wall from a published seed must get exactly these tiles.
    expect(shuffle(identity, prng('mahjong:0')).slice(0, 8)).toEqual([
      77, 38, 95, 33, 43, 102, 90, 19,
    ]);
  });

  it('handles trivial inputs', () => {
    expect(shuffle([], prng('x'))).toEqual([]);
    expect(shuffle([7], prng('x'))).toEqual([7]);
  });
});
