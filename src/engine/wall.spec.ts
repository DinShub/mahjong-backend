import { describe, expect, it } from 'vitest';

import {
  DEAD_WALL_SIZE,
  LIVE_WALL_DRAWS,
  MAX_DORA_INDICATORS,
  TILE_COUNT,
  kindOf,
} from '@contracts/tiles.js';

import {
  DEALT_TILES,
  DEAD_WALL_START,
  MAX_RINSHAN_DRAWS,
  assertWallAccounting,
  buildWall,
  deadWall,
  dealHands,
  dealToSeats,
  doraIndicators,
  drawRinshan,
  drawTile,
  drawsTaken,
  isLastDraw,
  liveRemaining,
  revealDora,
  uraIndicators,
  wallFromTiles,
} from './wall.js';

const identity = Array.from({ length: TILE_COUNT }, (_unused, i) => i);

describe('buildWall', () => {
  it('is a permutation of all 136 tiles', () => {
    const wall = buildWall('seed', 0);
    expect(wall.tiles).toHaveLength(TILE_COUNT);
    expect([...wall.tiles].sort((a, b) => a - b)).toEqual(identity);
  });

  it('starts with 70 live draws and one dora indicator', () => {
    const wall = buildWall('seed', 0);
    expect(liveRemaining(wall)).toBe(LIVE_WALL_DRAWS);
    expect(wall.drawIndex).toBe(DEALT_TILES);
    expect(doraIndicators(wall)).toHaveLength(1);
    expect(uraIndicators(wall)).toHaveLength(1);
    expect(deadWall(wall)).toHaveLength(DEAD_WALL_SIZE);
  });

  it('gives each hand of a game its own stream', () => {
    expect(buildWall('seed', 0).tiles).not.toEqual(buildWall('seed', 1).tiles);
    expect(buildWall('seed', 3).tiles).toEqual(buildWall('seed', 3).tiles);
  });

  it('keeps the dead wall disjoint from the live wall', () => {
    const wall = buildWall('seed', 0);
    const live = new Set(wall.tiles.slice(0, DEAD_WALL_START));
    for (const tile of deadWall(wall)) expect(live.has(tile)).toBe(false);
  });
});

describe('wallFromTiles', () => {
  it('accepts a full permutation', () => {
    expect(wallFromTiles(identity).tiles).toEqual(identity);
  });

  it('rejects the wrong length or duplicates', () => {
    expect(() => wallFromTiles(identity.slice(0, 100))).toThrow(RangeError);
    expect(() => wallFromTiles([...identity.slice(0, 135), 0])).toThrow(RangeError);
  });
});

describe('dealing', () => {
  it('deals 13 tiles each in 4-4-4-1 order', () => {
    const wall = wallFromTiles(identity);
    const hands = dealHands(wall);
    expect(hands.map((h) => h.length)).toEqual([13, 13, 13, 13]);
    // Dealer takes 0-3, then 16-19, then 32-35, then the single 48.
    expect(hands[0]).toEqual([0, 1, 2, 3, 16, 17, 18, 19, 32, 33, 34, 35, 48]);
    expect(hands[1]).toEqual([4, 5, 6, 7, 20, 21, 22, 23, 36, 37, 38, 39, 49]);
    expect(hands[3]).toEqual([12, 13, 14, 15, 28, 29, 30, 31, 44, 45, 46, 47, 51]);
  });

  it('uses every tile up to the first draw exactly once', () => {
    const wall = wallFromTiles(identity);
    const all = dealHands(wall).flat();
    expect(new Set(all).size).toBe(DEALT_TILES);
    expect([...all].sort((a, b) => a - b)).toEqual(identity.slice(0, DEALT_TILES));
  });

  it('places the dealer’s hand at the dealer’s seat', () => {
    const wall = wallFromTiles(identity);
    const byOffset = dealHands(wall);
    for (const dealer of [0, 1, 2, 3] as const) {
      const bySeat = dealToSeats(wallFromTiles(identity), dealer);
      expect(bySeat[dealer]).toEqual(byOffset[0]);
      expect(bySeat[(dealer + 1) % 4]).toEqual(byOffset[1]);
    }
  });
});

describe('drawing', () => {
  it('hands out live tiles in order and reports the last one', () => {
    const wall = wallFromTiles(identity);
    expect(drawTile(wall)).toBe(DEALT_TILES);
    expect(drawTile(wall)).toBe(DEALT_TILES + 1);
    expect(liveRemaining(wall)).toBe(LIVE_WALL_DRAWS - 2);
    expect(isLastDraw(wall)).toBe(false);
  });

  it('runs out after exactly 70 draws', () => {
    const wall = wallFromTiles(identity);
    for (let i = 0; i < LIVE_WALL_DRAWS - 1; i++) drawTile(wall);
    expect(isLastDraw(wall)).toBe(true);
    drawTile(wall);
    expect(liveRemaining(wall)).toBe(0);
    expect(() => drawTile(wall)).toThrow(RangeError);
    assertWallAccounting(wall);
  });

  it('takes a rinshan tile from the dead wall and shortens the live wall', () => {
    const wall = wallFromTiles(identity);
    const before = liveRemaining(wall);
    expect(drawRinshan(wall)).toBe(DEAD_WALL_START);
    expect(wall.rinshanDrawn).toBe(1);
    expect(liveRemaining(wall)).toBe(before - 1);
    assertWallAccounting(wall);
  });

  it('still allows exactly 70 draws with four kans', () => {
    const wall = wallFromTiles(identity);
    for (let i = 0; i < MAX_RINSHAN_DRAWS; i++) {
      drawRinshan(wall);
      revealDora(wall);
    }
    let live = 0;
    while (liveRemaining(wall) > 0) {
      drawTile(wall);
      live++;
    }
    expect(live).toBe(LIVE_WALL_DRAWS - MAX_RINSHAN_DRAWS);
    expect(drawsTaken(wall)).toBe(LIVE_WALL_DRAWS);
    assertWallAccounting(wall);
  });

  it('refuses a fifth rinshan draw', () => {
    const wall = wallFromTiles(identity);
    for (let i = 0; i < MAX_RINSHAN_DRAWS; i++) drawRinshan(wall);
    expect(() => drawRinshan(wall)).toThrow(RangeError);
  });

  it('never hands out a rinshan tile that the live wall could also deal', () => {
    const wall = wallFromTiles(identity);
    const rinshan = new Set<number>();
    for (let i = 0; i < MAX_RINSHAN_DRAWS; i++) rinshan.add(drawRinshan(wall));
    const live = new Set<number>();
    while (liveRemaining(wall) > 0) live.add(drawTile(wall));
    for (const tile of rinshan) expect(live.has(tile)).toBe(false);
  });
});

describe('dora indicators', () => {
  it('reveals one per kan, paired with its ura', () => {
    const wall = wallFromTiles(identity);
    expect(doraIndicators(wall)).toEqual([DEAD_WALL_START + MAX_RINSHAN_DRAWS]);
    expect(uraIndicators(wall)).toEqual([DEAD_WALL_START + MAX_RINSHAN_DRAWS + 1]);

    revealDora(wall);
    expect(doraIndicators(wall)).toHaveLength(2);
    expect(uraIndicators(wall)).toHaveLength(2);
    expect(doraIndicators(wall)[1]).toBe(DEAD_WALL_START + MAX_RINSHAN_DRAWS + 2);
  });

  it('caps at five', () => {
    const wall = wallFromTiles(identity);
    for (let i = 1; i < MAX_DORA_INDICATORS; i++) revealDora(wall);
    expect(doraIndicators(wall)).toHaveLength(MAX_DORA_INDICATORS);
    expect(() => revealDora(wall)).toThrow(RangeError);
  });

  it('never overlaps indicators with rinshan tiles', () => {
    const wall = wallFromTiles(identity);
    for (let i = 1; i < MAX_DORA_INDICATORS; i++) revealDora(wall);
    const indicators = new Set([...doraIndicators(wall), ...uraIndicators(wall)]);
    expect(indicators.size).toBe(MAX_DORA_INDICATORS * 2);
    for (let i = 0; i < MAX_RINSHAN_DRAWS; i++) {
      expect(indicators.has(DEAD_WALL_START + i)).toBe(false);
    }
  });

  it('catches a wall whose accounting has drifted', () => {
    const wall = wallFromTiles(identity);
    wall.drawIndex = wall.liveEnd + 1;
    expect(() => assertWallAccounting(wall)).toThrow(/over-drawn/);

    const skewed = wallFromTiles(identity);
    skewed.rinshanDrawn = 2;
    expect(() => assertWallAccounting(skewed)).toThrow(/accounting broken/);
  });

  it('draws indicators from real tiles', () => {
    const wall = buildWall('indicators', 7);
    for (const id of [...doraIndicators(wall), ...uraIndicators(wall)]) {
      expect(kindOf(id)).toBeGreaterThanOrEqual(0);
      expect(kindOf(id)).toBeLessThan(34);
    }
  });
});
