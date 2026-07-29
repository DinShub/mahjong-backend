import { describe, expect, it } from 'vitest';

import { kindOf, tileStrToKind } from '@contracts/tiles.js';
import type { TileStr } from '@contracts/tiles.js';

import { applyAction, emptyCounts, legalActions } from '@engine/index.js';
import { passAll, stackedGameFrom } from '@engine/testkit.js';

import {
  SAFE,
  dangerAgainst,
  dangerOf,
  genbutsuFor,
  isFullySafe,
  ryanmenChances,
  threatsIn,
} from './danger.js';
import type { Threat } from './danger.js';
import { viewOf } from '../testkit.js';

const kind = (tile: TileStr): number => tileStrToKind(tile);

function threat(...genbutsu: TileStr[]): Threat {
  return { seat: 1, genbutsu: new Set(genbutsu.map(kind)) };
}

function visibleWith(entries: Partial<Record<TileStr, number>>): Uint8Array {
  const counts = emptyCounts();
  for (const [tile, count] of Object.entries(entries)) {
    counts[kind(tile as TileStr)] = count ?? 0;
  }
  return counts;
}

describe('dangerAgainst', () => {
  const nothing = emptyCounts();

  it('treats genbutsu as safe under every model', () => {
    for (const model of ['none', 'suji', 'full'] as const) {
      expect(dangerAgainst(kind('5m'), threat('5m'), nothing, model)).toBe(SAFE);
    }
  });

  it('orders the ranks: middles above 3/7 above 2/8 above terminals', () => {
    const bare = threat();
    const danger = (tile: TileStr): number => dangerAgainst(kind(tile), bare, nothing, 'suji');
    expect(danger('5m')).toBeGreaterThan(danger('3m'));
    expect(danger('3m')).toBeGreaterThan(danger('2m'));
    expect(danger('2m')).toBeGreaterThan(danger('1m'));
  });

  it('reads suji only when the model allows it', () => {
    const suji = threat('2m', '8m');
    expect(dangerAgainst(kind('5m'), suji, nothing, 'none')).toBe(10);
    expect(dangerAgainst(kind('5m'), suji, nothing, 'suji')).toBe(4);
  });

  it('distinguishes half suji from both-sides suji on a middle tile', () => {
    expect(dangerAgainst(kind('5m'), threat('2m'), nothing, 'suji')).toBe(8);
    expect(dangerAgainst(kind('5m'), threat('2m', '8m'), nothing, 'suji')).toBe(4);
  });

  it('makes a terminal suji off one tile', () => {
    // 1m is caught by the 2m3m ryanmen, and nothing else with a ryanmen shape.
    expect(dangerAgainst(kind('1m'), threat('4m'), nothing, 'suji')).toBe(4);
    expect(dangerAgainst(kind('9m'), threat('6m'), nothing, 'suji')).toBe(4);
  });

  it('never calls an honour suji', () => {
    // 4z + 3 = nothing. Honours are read from copies, not from the pond's numbers.
    expect(dangerAgainst(kind('4z'), threat('1z'), nothing, 'suji')).toBe(6);
  });

  it('zeroes an honour nobody can hold a copy of', () => {
    const visible = visibleWith({ '5z': 4 });
    expect(dangerAgainst(kind('5z'), threat(), visible, 'suji')).toBe(SAFE);
  });

  it('drops an honour with one copy left to tanki-only danger', () => {
    const visible = visibleWith({ '6z': 3 });
    expect(dangerAgainst(kind('6z'), threat(), visible, 'suji')).toBe(2);
    // …but a bot that does not read danger sees an ordinary honour.
    expect(dangerAgainst(kind('6z'), threat(), visible, 'none')).toBe(6);
  });

  it('uses no-chance and one-chance only at the top difficulty', () => {
    // Every 3m and every 6m accounted for: no ryanmen can wait on 4m or 5m through them.
    const noChance = visibleWith({ '2m': 4, '6m': 4 });
    expect(ryanmenChances(kind('4m'), noChance)).toBe(0);
    expect(dangerAgainst(kind('4m'), threat(), noChance, 'full')).toBe(3);
    expect(dangerAgainst(kind('4m'), threat(), noChance, 'suji')).toBe(10);

    const oneChance = visibleWith({ '2m': 3, '6m': 3 });
    expect(ryanmenChances(kind('4m'), oneChance)).toBe(1);
    expect(dangerAgainst(kind('4m'), threat(), oneChance, 'full')).toBe(6);
  });

  it('counts a ryanmen chance from the scarcer of its two tiles, and takes the better side', () => {
    // 3m4m is dead (no 3m left); 6m7m has one 7m left, so exactly one chance survives.
    expect(ryanmenChances(kind('5m'), visibleWith({ '3m': 4, '6m': 2, '7m': 3 }))).toBe(1);
    // The live side wins even when the other is dead: 3m4m is gone, 6m7m is untouched.
    expect(ryanmenChances(kind('5m'), visibleWith({ '3m': 4 }))).toBe(4);
    expect(ryanmenChances(kind('1z'), visibleWith({}))).toBe(0);
  });

  it('takes the worst danger across several threats', () => {
    const threats = [threat('5m'), threat('1m')];
    // Genbutsu against the first, unknown against the second.
    expect(dangerOf(kind('5m'), threats, emptyCounts(), 'suji')).toBe(10);
    expect(dangerOf(kind('5m'), [threat('5m')], emptyCounts(), 'suji')).toBe(SAFE);
    expect(dangerOf(kind('5m'), [], emptyCounts(), 'suji')).toBe(SAFE);
  });

  it('knows a tile that is genbutsu against everyone', () => {
    expect(isFullySafe(kind('1z'), [threat('1z'), threat('1z', '2z')])).toBe(true);
    expect(isFullySafe(kind('1z'), [threat('1z'), threat('2z')])).toBe(false);
    expect(isFullySafe(kind('1z'), [])).toBe(true);
  });
});

describe('genbutsuFor', () => {
  /** Seat 0 riichis on its first discard; the others then discard one tile each. */
  function riichiThenDiscards(): ReturnType<typeof stackedGameFrom> {
    const state = stackedGameFrom({
      hands: ['123m456m789m11p22s', '19m19p19s1234567z', undefined, undefined],
      draws: '9s1z2z3z',
    });
    applyAction(state, 0, { type: 'draw' });
    const riichi = legalActions(state, 0).find(
      (action) => action.type === 'discard' && action.riichi === true,
    );
    applyAction(state, 0, riichi!);
    passAll(state);

    // Seat 1 draws and throws its own 9m — `tiles()` would name seat 0's copy, since every
    // fixture group is allocated from one pool starting at copy 0.
    applyAction(state, 1, { type: 'draw' });
    const nine = state.hands[1].concealed.find((tile) => kindOf(tile) === kind('9m'))!;
    applyAction(state, 1, { type: 'discard', tile: nine });
    passAll(state);
    return state;
  }

  it('collects the declarer’s own pond', () => {
    const state = riichiThenDiscards();
    const genbutsu = genbutsuFor(viewOf(state, 2), 0);
    expect(genbutsu.has(kind('9s'))).toBe(true);
  });

  it('collects everything passed since the declaration', () => {
    const state = riichiThenDiscards();
    const genbutsu = genbutsuFor(viewOf(state, 2), 0);
    // Seat 1 sits after seat 0 in the go-around, so its first discard came after the declaration.
    expect(genbutsu.has(kind('9m'))).toBe(true);
  });

  it('returns only the pond when the seat is not in riichi', () => {
    const state = riichiThenDiscards();
    const genbutsu = genbutsuFor(viewOf(state, 0), 1);
    expect(genbutsu.has(kind('9m'))).toBe(true);
    expect(genbutsu.has(kind('9s'))).toBe(false);
  });

  it('finds the riichi seats and nobody else', () => {
    const state = riichiThenDiscards();
    const threats = threatsIn(viewOf(state, 2), 2);
    expect(threats.map((entry) => entry.seat)).toEqual([0]);
    // A seat never threatens itself.
    expect(threatsIn(viewOf(state, 0), 0)).toEqual([]);
  });
});
