import { describe, expect, it } from 'vitest';

import {
  CALL_PRIORITY,
  MELD_TYPES,
  SEATS,
  SERVER_ONLY_ACTION_TYPES,
  STANDARD_RULES,
  YAKUMAN_IDS,
  YAKU_IDS,
  isSeat,
  seatFrom,
  seatWind,
} from './actions.js';
import type { Seat, Wind } from './actions.js';

describe('seats and winds', () => {
  it('recognises exactly the four seats', () => {
    expect(SEATS).toEqual([0, 1, 2, 3]);
    for (const seat of SEATS) expect(isSeat(seat)).toBe(true);
    for (const value of [-1, 4, 1.5, '0', null, undefined]) expect(isSeat(value)).toBe(false);
  });

  it('gives the dealer the east wind, whichever seat is dealing', () => {
    for (const dealer of SEATS) {
      expect(seatWind(dealer, dealer)).toBe(0);
      const winds = SEATS.map((seat) => seatWind(seat, dealer));
      expect([...winds].sort()).toEqual([0, 1, 2, 3]);
    }
  });

  it('rotates winds counter-clockwise from the dealer', () => {
    // Dealer at seat 2: seat 2 = East, 3 = South, 0 = West, 1 = North.
    const expected: Record<Seat, Wind> = { 2: 0, 3: 1, 0: 2, 1: 3 };
    for (const seat of SEATS) expect(seatWind(seat, 2)).toBe(expected[seat]);
  });

  it('walks turn order in both directions and wraps', () => {
    expect(seatFrom(0, 1)).toBe(1);
    expect(seatFrom(3, 1)).toBe(0);
    expect(seatFrom(0, -1)).toBe(3);
    expect(seatFrom(2, 4)).toBe(2);
    expect(seatFrom(1, 7)).toBe(0);
    for (const seat of SEATS) expect(seatFrom(seat, 0)).toBe(seat);
  });

  it('makes the chi-eligible seat the one after the discarder', () => {
    // Chi is only legal from the player to your left, i.e. the seat that discarded just before you.
    for (const discarder of SEATS) {
      expect(seatFrom(discarder, 1)).toBe(((discarder + 1) % 4) as Seat);
    }
  });
});

describe('call priority', () => {
  it('ranks ron above pon/kan above chi', () => {
    expect(CALL_PRIORITY.ron).toBeGreaterThan(CALL_PRIORITY.pon);
    expect(CALL_PRIORITY.pon).toBe(CALL_PRIORITY.daiminkan);
    expect(CALL_PRIORITY.daiminkan).toBeGreaterThan(CALL_PRIORITY.chi);
    expect(CALL_PRIORITY.chi).toBeGreaterThan(CALL_PRIORITY.pass);
  });
});

describe('vocabulary', () => {
  it('keeps yaku ids unique and includes every yakuman', () => {
    expect(new Set(YAKU_IDS).size).toBe(YAKU_IDS.length);
    expect(YAKU_IDS).toHaveLength(42);
    for (const id of YAKUMAN_IDS) expect(YAKU_IDS).toContain(id);
    // 12, not 13: renhou is disabled and double yakuman are off (docs/01-ruleset.md §10).
    expect(YAKUMAN_IDS).toHaveLength(12);
  });

  it('lists the five meld types', () => {
    expect(MELD_TYPES).toEqual(['chi', 'pon', 'daiminkan', 'shouminkan', 'ankan']);
  });

  it('marks draw and auto-discard as server-originated', () => {
    expect(SERVER_ONLY_ACTION_TYPES).toEqual(['draw', 'auto-discard']);
  });

  it('freezes nothing a table may vary except length', () => {
    expect(STANDARD_RULES.profile).toBe('standard');
    expect(['tonpuusen', 'hanchan']).toContain(STANDARD_RULES.length);
  });
});
