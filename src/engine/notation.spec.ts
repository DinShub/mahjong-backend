import { describe, expect, it } from 'vitest';

import { RED_TILE_IDS, tileIdToStr } from '@contracts/tiles.js';

import { parseHand, parseTiles } from './notation.js';

const strs = (ids: readonly number[]): string[] => ids.map(tileIdToStr);

describe('parseHand', () => {
  it('reads a plain 13-tile hand', () => {
    const hand = parseHand('123m456p789s11z22z');
    expect(hand.concealed).toHaveLength(13);
    expect(strs(hand.concealed)).toEqual([
      '1m',
      '2m',
      '3m',
      '4p',
      '5p',
      '6p',
      '7s',
      '8s',
      '9s',
      '1z',
      '1z',
      '2z',
      '2z',
    ]);
    expect(hand.melds).toEqual([]);
    expect(hand.winningTile).toBeNull();
  });

  it('ignores whitespace and accepts repeated suit markers', () => {
    expect(strs(parseHand('1m 2m 3m').concealed)).toEqual(strs(parseHand('123m').concealed));
  });

  it('resolves 0m/0p/0s to the fixed red instances', () => {
    const hand = parseHand('0m0p0s');
    expect(hand.concealed).toEqual([...RED_TILE_IDS].sort((a, b) => a - b));
    expect(strs(hand.concealed)).toEqual(['0m', '0p', '0s']);
  });

  it('gives a plain five an ordinary copy', () => {
    const hand = parseHand('5m');
    expect(strs(hand.concealed)).toEqual(['5m']);
  });

  it('falls back to the red copy only when the ordinary three are used', () => {
    // Four 5m can only be three ordinary copies plus the red one.
    const hand = parseHand('5555m');
    expect(strs(hand.concealed).filter((s) => s === '0m')).toHaveLength(1);
    expect(new Set(hand.concealed).size).toBe(4);
  });

  it('rejects a fifth copy', () => {
    expect(() => parseHand('55555m')).toThrow(SyntaxError);
    expect(() => parseHand('11111z')).toThrow(SyntaxError);
  });

  it('rejects a duplicated red five', () => {
    expect(() => parseHand('0m0m')).toThrow(SyntaxError);
  });

  it('reads the winning tile after +', () => {
    const hand = parseHand('123m456p789s11z22z +2z');
    expect(hand.concealed).toHaveLength(13);
    expect(hand.winningTile).not.toBeNull();
    expect(tileIdToStr(hand.winningTile!)).toBe('2z');
  });

  it('rejects more than one winning tile', () => {
    expect(() => parseHand('123m +1m +2m')).toThrow(SyntaxError);
    expect(() => parseHand('123m +12m')).toThrow(SyntaxError);
  });
});

describe('parseHand melds', () => {
  it('infers pon from three identical tiles', () => {
    const [meld] = parseHand('123m456p11z [222z]').melds;
    expect(meld?.type).toBe('pon');
    expect(strs(meld!.tiles)).toEqual(['2z', '2z', '2z']);
    expect(meld?.calledIndex).toBe(0);
    expect(meld?.calledTile).toBe(meld?.tiles[0]);
  });

  it('infers chi from three consecutive tiles', () => {
    const [meld] = parseHand('[456p]').melds;
    expect(meld?.type).toBe('chi');
    expect(meld?.from).toBe(3);
  });

  it('infers daiminkan from four tiles in square brackets', () => {
    const [meld] = parseHand('[2222z]').melds;
    expect(meld?.type).toBe('daiminkan');
    expect(meld?.tiles).toHaveLength(4);
  });

  it('reads an ankan from angle brackets', () => {
    const [meld] = parseHand('<2222z>').melds;
    expect(meld?.type).toBe('ankan');
    expect(meld?.calledTile).toBeNull();
    expect(meld?.from).toBeNull();
    expect(meld?.calledIndex).toBeNull();
  });

  it('accepts an explicit type and source seat', () => {
    const [meld] = parseHand('[shouminkan:5555p@2]').melds;
    expect(meld?.type).toBe('shouminkan');
    expect(meld?.from).toBe(2);
  });

  it('marks the called tile with *', () => {
    const [meld] = parseHand('[4*56p]').melds;
    expect(meld?.calledIndex).toBe(0);
    const [second] = parseHand('[45*6p]').melds;
    expect(second?.calledIndex).toBe(1);
    expect(tileIdToStr(second!.calledTile!)).toBe('5p');
  });

  it('rejects malformed melds', () => {
    expect(() => parseHand('[135p]')).toThrow(SyntaxError);
    expect(() => parseHand('[12p]')).toThrow(SyntaxError);
    expect(() => parseHand('[chi:222z]')).toThrow(SyntaxError);
    expect(() => parseHand('[pon:123m]')).toThrow(SyntaxError);
    expect(() => parseHand('[789z]')).toThrow(SyntaxError);
    expect(() => parseHand('[123m')).toThrow(SyntaxError);
    expect(() => parseHand('[wat:123m]')).toThrow(SyntaxError);
    expect(() => parseHand('[123m@9]')).toThrow(SyntaxError);
  });

  it('rejects nonsense input', () => {
    expect(() => parseHand('12')).toThrow(SyntaxError);
    expect(() => parseHand('m')).toThrow(SyntaxError);
    expect(() => parseHand('123x')).toThrow(SyntaxError);
    expect(() => parseHand('*1m')).toThrow(SyntaxError);
  });

  it('never hands the same physical tile to two places', () => {
    const hand = parseHand('555m [555p] <5555s>');
    const all = [...hand.concealed, ...hand.melds.flatMap((m) => m.tiles)];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('parseTiles', () => {
  it('folds the winning tile into the list', () => {
    expect(parseTiles('123m +4m')).toHaveLength(4);
  });

  it('refuses melds', () => {
    expect(() => parseTiles('[123m]')).toThrow(SyntaxError);
  });
});
