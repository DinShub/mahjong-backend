import { describe, expect, it } from 'vitest';

import {
  ALL_TILE_STRS,
  COPIES_PER_KIND,
  RED_FIVE_KINDS,
  RED_TILE_IDS,
  TILE_COUNT,
  TILE_KIND_COUNT,
  YAOCHUU_KINDS,
  compareTileStr,
  copyOf,
  doraFromIndicator,
  doraFromIndicatorKind,
  isDragonKind,
  isHonorKind,
  isRedTileId,
  isRedTileStr,
  isSimpleKind,
  isTerminalKind,
  isTileId,
  isTileKind,
  isTileStr,
  isWindKind,
  isYaochuuKind,
  kindOf,
  kindOfSuitRank,
  kindToStr,
  rankOfKind,
  suitOfKind,
  tileIdOf,
  tileIdToStr,
  tileStrToCanonicalId,
  tileStrToKind,
} from './tiles.js';
import type { TileKind, TileStr } from './tiles.js';

const allKinds: TileKind[] = Array.from({ length: TILE_KIND_COUNT }, (_unused, kind) => kind);
const allIds = Array.from({ length: TILE_COUNT }, (_unused, id) => id);

describe('kind/id arithmetic', () => {
  it('maps every id to a kind and back', () => {
    for (const id of allIds) {
      const kind = kindOf(id);
      expect(kind).toBeGreaterThanOrEqual(0);
      expect(kind).toBeLessThan(TILE_KIND_COUNT);
      expect(tileIdOf(kind, copyOf(id))).toBe(id);
    }
  });

  it('gives each kind exactly 4 copies', () => {
    for (const kind of allKinds) {
      const ids = Array.from({ length: COPIES_PER_KIND }, (_unused, copy) => tileIdOf(kind, copy));
      expect(new Set(ids).size).toBe(COPIES_PER_KIND);
      expect(ids.every((id) => kindOf(id) === kind)).toBe(true);
    }
  });

  it('rejects out-of-range values', () => {
    expect(isTileId(-1)).toBe(false);
    expect(isTileId(136)).toBe(false);
    expect(isTileId(1.5)).toBe(false);
    expect(isTileKind(34)).toBe(false);
    expect(() => kindOf(136)).toThrow(RangeError);
    expect(() => tileIdOf(0, 4)).toThrow(RangeError);
    expect(() => tileIdOf(34, 0)).toThrow(RangeError);
    expect(() => kindOfSuitRank('z', 8)).toThrow(RangeError);
    expect(() => kindToStr(34)).toThrow(RangeError);
    expect(() => rankOfKind(-1)).toThrow(RangeError);
    expect(() => tileStrToKind('11m' as TileStr)).toThrow(RangeError);
  });
});

describe('classification', () => {
  it('splits the 34 kinds into the documented groups', () => {
    expect(allKinds.filter(isHonorKind)).toHaveLength(7);
    expect(allKinds.filter(isWindKind)).toHaveLength(4);
    expect(allKinds.filter(isDragonKind)).toHaveLength(3);
    expect(allKinds.filter(isTerminalKind)).toHaveLength(6);
    expect(YAOCHUU_KINDS).toHaveLength(13);
    expect(allKinds.filter(isSimpleKind)).toHaveLength(21);
  });

  it('treats yaochuu as terminal-or-honor and simple as its complement', () => {
    for (const kind of allKinds) {
      expect(isYaochuuKind(kind)).toBe(isHonorKind(kind) || isTerminalKind(kind));
      expect(isSimpleKind(kind)).toBe(!isYaochuuKind(kind));
    }
  });

  it('derives suit and rank arithmetically', () => {
    expect(suitOfKind(0)).toBe('m');
    expect(suitOfKind(8)).toBe('m');
    expect(suitOfKind(9)).toBe('p');
    expect(suitOfKind(18)).toBe('s');
    expect(suitOfKind(27)).toBe('z');
    expect(rankOfKind(0)).toBe(1);
    expect(rankOfKind(8)).toBe(9);
    expect(rankOfKind(27)).toBe(1);
    expect(rankOfKind(33)).toBe(7);

    for (const kind of allKinds) {
      expect(kindOfSuitRank(suitOfKind(kind), rankOfKind(kind))).toBe(kind);
    }
  });
});

describe('red fives', () => {
  it('fixes the three red instances at kind*4', () => {
    expect(RED_TILE_IDS).toEqual([16, 52, 88]);
    expect(RED_TILE_IDS.map(kindOf)).toEqual([...RED_FIVE_KINDS]);
    expect(RED_TILE_IDS.every((id) => copyOf(id) === 0)).toBe(true);
    expect(allIds.filter(isRedTileId)).toEqual([...RED_TILE_IDS]);
  });

  it('renders red fives as 0m/0p/0s and nothing else', () => {
    expect(tileIdToStr(16)).toBe('0m');
    expect(tileIdToStr(52)).toBe('0p');
    expect(tileIdToStr(88)).toBe('0s');
    expect(tileIdToStr(17)).toBe('5m');
    expect(allIds.filter((id) => isRedTileStr(tileIdToStr(id)))).toEqual([...RED_TILE_IDS]);
  });
});

describe('wire conversion', () => {
  it('has exactly the 37 documented strings', () => {
    expect(ALL_TILE_STRS).toHaveLength(37);
    expect(new Set(ALL_TILE_STRS).size).toBe(37);
    expect(ALL_TILE_STRS.every(isTileStr)).toBe(true);
    for (const bad of ['10m', '0z', '8z', '5', 'm5', '', '5M']) {
      expect(isTileStr(bad)).toBe(false);
    }
  });

  it('round-trips every TileStr through its canonical id', () => {
    for (const value of ALL_TILE_STRS) {
      const id = tileStrToCanonicalId(value);
      expect(isTileId(id)).toBe(true);
      expect(tileIdToStr(id)).toBe(value);
    }
  });

  it('round-trips every TileId through its string', () => {
    for (const id of allIds) {
      expect(tileStrToKind(tileIdToStr(id))).toBe(kindOf(id));
    }
  });

  it('never hands out the red copy for a plain five', () => {
    for (const kind of RED_FIVE_KINDS) {
      const plain = tileStrToCanonicalId(kindToStr(kind));
      expect(isRedTileId(plain)).toBe(false);
      expect(kindOf(plain)).toBe(kind);
    }
  });

  it('sorts by kind with the red five ahead of its plain copies', () => {
    const hand: TileStr[] = ['5m', '1z', '0m', '9p', '1m'];
    expect([...hand].sort(compareTileStr)).toEqual(['1m', '0m', '5m', '9p', '1z']);
  });
});

describe('dora indicators', () => {
  it('advances within the numbered suits and wraps 9 → 1', () => {
    expect(doraFromIndicatorKind(0)).toBe(1); // 1m -> 2m
    expect(doraFromIndicatorKind(7)).toBe(8); // 8m -> 9m
    expect(doraFromIndicatorKind(8)).toBe(0); // 9m -> 1m
    expect(doraFromIndicatorKind(17)).toBe(9); // 9p -> 1p
    expect(doraFromIndicatorKind(26)).toBe(18); // 9s -> 1s
  });

  it('cycles winds and dragons within their own group', () => {
    expect(doraFromIndicatorKind(27)).toBe(28); // E -> S
    expect(doraFromIndicatorKind(28)).toBe(29); // S -> W
    expect(doraFromIndicatorKind(29)).toBe(30); // W -> N
    expect(doraFromIndicatorKind(30)).toBe(27); // N -> E
    expect(doraFromIndicatorKind(31)).toBe(32); // Haku -> Hatsu
    expect(doraFromIndicatorKind(32)).toBe(33); // Hatsu -> Chun
    expect(doraFromIndicatorKind(33)).toBe(31); // Chun -> Haku
  });

  it('keeps every indicator inside its own group', () => {
    for (const kind of allKinds) {
      const dora = doraFromIndicatorKind(kind);
      expect(suitOfKind(dora)).toBe(suitOfKind(kind));
      expect(isWindKind(dora)).toBe(isWindKind(kind));
      expect(isDragonKind(dora)).toBe(isDragonKind(kind));
    }
  });

  it('is a permutation of the 34 kinds', () => {
    expect(new Set(allKinds.map(doraFromIndicatorKind)).size).toBe(TILE_KIND_COUNT);
  });

  it('ignores which physical copy the indicator is, including red fives', () => {
    for (const id of allIds) {
      expect(doraFromIndicator(id)).toBe(doraFromIndicatorKind(kindOf(id)));
    }
    expect(doraFromIndicator(16)).toBe(doraFromIndicatorKind(4)); // red 5m indicates 6m
    expect(doraFromIndicator(16)).toBe(5);
  });
});
