import { describe, expect, it } from 'vitest';

import type { Action } from '@contracts/actions.js';

import { DEFAULT_PACING, INSTANT_PACING, decisionDelayMs, isDeliberateDecision } from './pacing.js';
import { MAX_RNG, ZERO_RNG, seededRng } from './testkit.js';

const DISCARD: Action[] = [{ type: 'discard', tile: '1m' }];
const CALL: Action[] = [{ type: 'pon', tiles: ['1z', '1z'] }, { type: 'pass' }];
const RIICHI: Action[] = [{ type: 'discard', tile: '1m', riichi: true }];

describe('isDeliberateDecision', () => {
  it('treats calls, kans and riichi as the slower kind', () => {
    expect(isDeliberateDecision(CALL)).toBe(true);
    expect(isDeliberateDecision(RIICHI)).toBe(true);
    expect(isDeliberateDecision([{ type: 'ankan', kind: 4 }])).toBe(true);
    expect(isDeliberateDecision(DISCARD)).toBe(false);
  });
});

describe('decisionDelayMs', () => {
  it('stays inside the documented 400–1200 ms band for an ordinary discard', () => {
    const rng = seededRng('pacing');
    for (let n = 0; n < 200; n++) {
      const delay = decisionDelayMs(DISCARD, rng);
      expect(delay).toBeGreaterThanOrEqual(DEFAULT_PACING.minMs);
      expect(delay).toBeLessThanOrEqual(DEFAULT_PACING.maxMs);
    }
  });

  it('waits longer over a call', () => {
    expect(decisionDelayMs(CALL, ZERO_RNG)).toBe(DEFAULT_PACING.callMinMs);
    expect(decisionDelayMs(CALL, MAX_RNG)).toBe(DEFAULT_PACING.callMaxMs);
  });

  it('spans the whole band rather than clustering', () => {
    expect(decisionDelayMs(DISCARD, ZERO_RNG)).toBe(DEFAULT_PACING.minMs);
    expect(decisionDelayMs(DISCARD, MAX_RNG)).toBe(DEFAULT_PACING.maxMs);
  });

  it('is zero for the harness', () => {
    expect(decisionDelayMs(DISCARD, MAX_RNG, INSTANT_PACING)).toBe(0);
    expect(decisionDelayMs(CALL, MAX_RNG, INSTANT_PACING)).toBe(0);
  });

  it('handles a degenerate band without asking the rng for a zero-width range', () => {
    const config = { minMs: 500, maxMs: 500, callMinMs: 500, callMaxMs: 400 };
    expect(decisionDelayMs(DISCARD, ZERO_RNG, config)).toBe(500);
    expect(decisionDelayMs(CALL, ZERO_RNG, config)).toBe(500);
  });
});
