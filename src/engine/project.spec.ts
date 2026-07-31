import { describe, expect, it } from 'vitest';

import { SEATS } from '@contracts/actions.js';
import type { GameEvent } from '@contracts/actions.js';

import { concealedTilesRevealed, disclosedTiles, project, projectAll } from '@contracts/project.js';
import type { Viewer } from '@contracts/project.js';
import { newGame, runGame } from './testkit.js';

const VIEWERS: Viewer[] = [0, 1, 2, 3, null];

function gameEvents(seed: string): GameEvent[] {
  const state = newGame(seed);
  const events = runGame(state);
  return [
    {
      t: 'game-start',
      config: state.config,
      players: [],
      seedHash: 'hash',
      seed: state.seed,
    },
    ...events,
  ];
}

describe('hand-start', () => {
  const event: GameEvent = {
    t: 'hand-start',
    handIndex: 0,
    round: 0,
    kyoku: 1,
    honba: 0,
    riichiSticks: 0,
    dealer: 0,
    scores: [25_000, 25_000, 25_000, 25_000],
    hands: [['1m'], ['2m'], ['3m'], ['4m']],
    doraIndicator: '5m',
  };

  it('shows the viewer their own tiles and nobody else’s', () => {
    for (const seat of SEATS) {
      const projected = project(event, seat);
      if (projected.t !== 'hand-start') throw new Error('wrong event');
      expect(projected.hands[seat]).toEqual(event.hands[seat]);
      for (const other of SEATS) {
        if (other === seat) continue;
        expect(projected.hands[other]).toBeNull();
      }
    }
  });

  it('shows a spectator nothing', () => {
    const projected = project(event, null);
    if (projected.t !== 'hand-start') throw new Error('wrong event');
    expect(projected.hands).toEqual([null, null, null, null]);
  });

  it('leaves the original event untouched', () => {
    const before = structuredClone(event);
    project(event, 0);
    expect(event).toEqual(before);
  });
});

describe('draw', () => {
  const event: GameEvent = {
    t: 'draw',
    seat: 2,
    tile: '5p',
    fromRinshan: false,
    wallRemaining: 40,
  };

  it('names the tile only for the drawer', () => {
    expect(project(event, 2)).toMatchObject({ tile: '5p' });
    for (const viewer of [0, 1, 3, null] as Viewer[]) {
      expect(project(event, viewer)).toMatchObject({ tile: null });
    }
  });

  it('still tells everyone that a draw happened', () => {
    const projected = project(event, 0);
    expect(projected).toMatchObject({ t: 'draw', seat: 2, wallRemaining: 40 });
  });
});

describe('game-start', () => {
  it('withholds the seed from everyone', () => {
    const event: GameEvent = {
      t: 'game-start',
      config: { profile: 'standard' } as never,
      players: [],
      seedHash: 'abc',
      seed: 'the-actual-seed',
    };
    for (const viewer of VIEWERS) {
      const projected = project(event, viewer);
      expect(projected).not.toHaveProperty('seed');
      expect(projected).toMatchObject({ seedHash: 'abc' });
    }
  });
});

describe('game-end', () => {
  it('releases the seed so the walls can be verified', () => {
    const event: GameEvent = { t: 'game-end', placements: [], seed: 'the-actual-seed' };
    expect(project(event, 0)).toMatchObject({ seed: 'the-actual-seed' });
  });
});

describe('public events', () => {
  it('pass through unchanged', () => {
    const events: GameEvent[] = [
      { t: 'discard', seat: 1, tile: '3m', tsumogiri: false, riichi: false },
      { t: 'dora-revealed', indicator: '7z' },
      { t: 'riichi-accepted', seat: 2, sticks: 1, scores: [] },
      { t: 'hand-end', nextDealer: 1, nextHonba: 0, riichiSticks: 0 },
    ];
    for (const event of events) {
      for (const viewer of VIEWERS) {
        expect(project(event, viewer)).toEqual(event);
      }
    }
  });
});

describe('the leak property', () => {
  /**
   * The one that matters: over whole games, no projection ever hands a viewer a concealed tile
   * belonging to another seat. Everything else in this file is a special case of it.
   */
  const seeds = ['leak-1', 'leak-2', 'leak-3'];

  for (const seed of seeds) {
    it(`never reveals another seat's concealed tiles — ${seed}`, () => {
      const events = gameEvents(seed);
      for (const event of events) {
        // Hands are public at a win or a draw; that is what those events are for.
        if (event.t === 'agari' || event.t === 'ryuukyoku') continue;
        for (const viewer of VIEWERS) {
          const projected = project(event, viewer);
          for (const seat of SEATS) {
            if (seat === viewer) continue;
            expect({
              seed,
              event: event.t,
              viewer,
              seat,
              leaked: concealedTilesRevealed(projected, seat),
            }).toEqual({ seed, event: event.t, viewer, seat, leaked: [] });
          }
        }
      }
    });
  }

  it('never leaks the seed before the game ends', () => {
    for (const seed of seeds) {
      const events = gameEvents(seed);
      for (const event of events) {
        if (event.t === 'game-end') continue;
        for (const viewer of VIEWERS) {
          expect(JSON.stringify(project(event, viewer))).not.toContain(seed);
        }
      }
    }
  });

  it('gives every seat at least their own tiles', () => {
    const events = gameEvents('leak-own');
    for (const seat of SEATS) {
      const mine = projectAll(events, seat)
        .filter((event) => event.t === 'hand-start' || event.t === 'draw')
        .flatMap((event) => concealedTilesRevealed(event, seat));
      expect(mine.length).toBeGreaterThan(0);
    }
  });
});

describe('disclosedTiles', () => {
  it('lists what an event puts on the table', () => {
    expect(
      disclosedTiles({ t: 'discard', seat: 0, tile: '3m', tsumogiri: false, riichi: false }),
    ).toEqual(['3m']);
    expect(disclosedTiles({ t: 'dora-revealed', indicator: '7z' })).toEqual(['7z']);
    expect(disclosedTiles({ t: 'hand-end', nextDealer: 0, nextHonba: 0, riichiSticks: 0 })).toEqual(
      [],
    );
  });

  it('counts a redacted draw as disclosing nothing', () => {
    const event: GameEvent = {
      t: 'draw',
      seat: 1,
      tile: '5p',
      fromRinshan: false,
      wallRemaining: 1,
    };
    expect(disclosedTiles(project(event, 0))).toEqual([]);
    expect(disclosedTiles(project(event, 1))).toEqual(['5p']);
  });
});
