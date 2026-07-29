import { describe, expect, it } from 'vitest';

import { parseHand } from '../notation.js';
import { toCounts } from './counts.js';
import { decompose, decomposeChiitoi, decomposeKokushi, decomposeStandard } from './decompose.js';
import type { Block, Decomposition } from './decompose.js';

function readings(notation: string): Decomposition[] {
  const parsed = parseHand(notation);
  const tiles =
    parsed.winningTile === null ? parsed.concealed : [...parsed.concealed, parsed.winningTile];
  return decompose(toCounts(tiles), parsed.melds);
}

function describeBlocks(blocks: readonly Block[]): string[] {
  return blocks.map((b) => `${b.type}:${String(b.kind)}`).sort();
}

function shapes(list: readonly Decomposition[]): string[][] {
  return list.map((d) => describeBlocks(d.blocks)).sort((a, b) => a.join().localeCompare(b.join()));
}

describe('decomposeStandard', () => {
  it('finds the single reading of an unambiguous hand', () => {
    const found = readings('123m456m789m123p11z');
    expect(found).toHaveLength(1);
    expect(found[0]?.form).toBe('standard');
    expect(found[0]?.pairKind).toBe(27);
    expect(found[0]?.blocks).toHaveLength(5);
  });

  it('finds both readings of 111222333m', () => {
    // Three triplets or three identical runs — the difference between toitoi and ryanpeikou.
    const found = readings('111222333m456p11z');
    expect(shapes(found)).toEqual([
      ['koutsu:0', 'koutsu:1', 'koutsu:2', 'pair:27', 'shuntsu:12'],
      ['pair:27', 'shuntsu:0', 'shuntsu:0', 'shuntsu:0', 'shuntsu:12'],
    ]);
  });

  it('finds both readings of 22334455m', () => {
    // 22m + 345m + 345m, or 234m + 234m + 55m. Different pair, so different fu and different
    // yaku — this is exactly the ambiguity the payout comparison exists to resolve.
    const found = readings('22334455m678p11z +1z');
    expect(shapes(found)).toEqual([
      ['koutsu:27', 'pair:1', 'shuntsu:14', 'shuntsu:2', 'shuntsu:2'],
      ['koutsu:27', 'pair:4', 'shuntsu:1', 'shuntsu:1', 'shuntsu:14'],
    ]);
  });

  it('rejects a hand of the wrong size', () => {
    const parsed = parseHand('123m456m789m123p1z');
    expect(decomposeStandard(toCounts(parsed.concealed), [])).toEqual([]);
  });

  it('counts melds as sets and marks them', () => {
    const found = readings('11z [123m] [456m] [789m] [123p]');
    expect(found).toHaveLength(1);
    const blocks = found[0]!.blocks;
    expect(blocks.filter((b) => b.fromMeld)).toHaveLength(4);
    expect(blocks.filter((b) => b.open)).toHaveLength(4);
    expect(blocks.find((b) => b.type === 'pair')?.fromMeld).toBe(false);
  });

  it('marks an ankan as a concealed kantsu', () => {
    const found = readings('123m456m789m11z <2222z>');
    expect(found).toHaveLength(1);
    const kan = found[0]!.blocks.find((b) => b.type === 'kantsu');
    expect(kan).toMatchObject({ fromMeld: true, open: false, kind: 28 });
  });

  it('returns nothing for an incomplete shape', () => {
    expect(readings('123m456m789m123p12z').filter((d) => d.form === 'standard')).toEqual([]);
  });

  it('never returns duplicate readings', () => {
    // 1111m 23m can be read as koutsu-then-run or run-then-koutsu; both are the same partition.
    const found = readings('1111m23m456p789p11z');
    const keys = shapes(found).map((s) => s.join('|'));
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('decomposeChiitoi', () => {
  it('reads seven distinct pairs', () => {
    const found = readings('1133m5577p99s11z2z +2z');
    const chiitoi = found.filter((d) => d.form === 'chiitoi');
    expect(chiitoi).toHaveLength(1);
    expect(chiitoi[0]?.blocks).toHaveLength(7);
  });

  it('refuses four of a kind standing in for two pairs', () => {
    const parsed = parseHand('1111m2222m3333p44p');
    expect(decomposeChiitoi(toCounts(parsed.concealed), [])).toEqual([]);
  });

  it('refuses an open hand', () => {
    const parsed = parseHand('1133m5577p99s [222z]');
    expect(decomposeChiitoi(toCounts(parsed.concealed), parsed.melds)).toEqual([]);
  });

  it('coexists with a standard reading for ryanpeikou shapes', () => {
    // 112233m 445566p 77s parses as both ryanpeikou and chiitoitsu; the scorer picks by payout.
    const found = readings('112233m445566p77s');
    expect(found.map((d) => d.form)).toContain('standard');
    expect(found.map((d) => d.form)).toContain('chiitoi');
  });
});

describe('decomposeKokushi', () => {
  it('reads the thirteen orphans', () => {
    const found = readings('19m19p19s1234567z +1m');
    const kokushi = found.filter((d) => d.form === 'kokushi');
    expect(kokushi).toHaveLength(1);
    expect(kokushi[0]?.pairKind).toBe(0);
  });

  it('refuses a missing kind or a simple tile', () => {
    // 9m absent: the doubled 7z cannot stand in for it.
    const noNine = parseHand('11m19p19s12345677z');
    expect(decomposeKokushi(toCounts(noNine.concealed), [])).toEqual([]);
    const withSimple = parseHand('19m19p19s1234567z +5m');
    expect(
      decomposeKokushi(toCounts([...withSimple.concealed, withSimple.winningTile!]), []),
    ).toEqual([]);
  });

  it('refuses an open hand', () => {
    const parsed = parseHand('19m19p19s1234z [555z]');
    expect(decomposeKokushi(toCounts(parsed.concealed), parsed.melds)).toEqual([]);
  });
});
