import { describe, expect, it } from 'vitest';

import { BASELINE_KNOBS, knobsFor } from './knobs.js';

describe('BASELINE_KNOBS', () => {
  it('makes easy the one that pushes and reads nothing', () => {
    // `docs/10-bots.md` §3: "easy folds rarely and reads no danger — the goal is a bot a beginner
    // can beat."
    expect(BASELINE_KNOBS.easy.danger).toBe('none');
    expect(BASELINE_KNOBS.easy.foldShanten).toBeGreaterThan(BASELINE_KNOBS.normal.foldShanten);
    expect(BASELINE_KNOBS.easy.mistakePerMille).toBeGreaterThan(
      BASELINE_KNOBS.normal.mistakePerMille,
    );
  });

  it('makes hard the one that reads everything and never slips', () => {
    expect(BASELINE_KNOBS.hard.danger).toBe('full');
    expect(BASELINE_KNOBS.hard.mistakePerMille).toBe(0);
  });

  it('folds a worthless hand sooner than a valuable one', () => {
    for (const level of ['easy', 'normal', 'hard'] as const) {
      expect(BASELINE_KNOBS[level].foldShantenNoDora).toBeLessThan(
        BASELINE_KNOBS[level].foldShanten,
      );
    }
  });
});

describe('knobsFor', () => {
  it('returns the level’s defaults with no params', () => {
    expect(knobsFor('normal')).toEqual(BASELINE_KNOBS.normal);
  });

  it('layers a profile’s params on top', () => {
    const knobs = knobsFor('normal', { foldShanten: 3, mistakePerMille: 0, danger: 'full' });
    expect(knobs.foldShanten).toBe(3);
    expect(knobs.mistakePerMille).toBe(0);
    expect(knobs.danger).toBe('full');
    expect(knobs.riichiMinWaitLate).toBe(BASELINE_KNOBS.normal.riichiMinWaitLate);
  });

  it('ignores keys it does not know and values of the wrong type', () => {
    // A profile row written for a later policy must not be able to break a `baseline_v1` seat.
    const knobs = knobsFor('hard', {
      unrelated: 'whatever',
      foldShanten: 'two',
      requireYakuPlan: 1,
    });
    expect(knobs).toEqual(BASELINE_KNOBS.hard);
  });

  it('rejects a danger model it cannot honour', () => {
    expect(knobsFor('normal', { danger: 'psychic' }).danger).toBe(BASELINE_KNOBS.normal.danger);
  });

  it('never mutates the shared defaults', () => {
    const knobs = knobsFor('easy', { foldShanten: 9 });
    expect(knobs.foldShanten).toBe(9);
    expect(BASELINE_KNOBS.easy.foldShanten).not.toBe(9);
  });
});
