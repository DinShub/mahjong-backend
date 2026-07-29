/**
 * The fixtures the soak found, replayed as regression tests.
 *
 * Spec: `tasks/backlog.md` M2 → "Fixtures committed for: yakuman, double/triple ron, suukaikan,
 * nagashi mangan, chankan, kyuushu"; `tasks/milestones.md` M2 → *"Done when: the soak run completes
 * clean and has produced regression fixtures for yakuman, triple ron, suukaikan, nagashi mangan,
 * and chankan."*
 *
 * Each fixture is a seed, a starting position and an action list. Replaying it rebuilds the wall
 * from the seed and re-applies every action, then checks two things: that the rare situation still
 * arises, and that it still pays exactly what it paid when it was collected. Nothing about the bot
 * policy is involved, so these keep working when the policy changes — which is the point, because
 * the situations are the ones no unit test would ever reach.
 *
 * Re-collect with `npm run bots:soak -- --games 20000 --collect` after deleting a file.
 */

import { describe, expect, it } from 'vitest';

import { expectationOf, loadFixtures, replayFixture, situationsIn } from './fixtures.js';

/** The situations the milestone requires, as opposed to the ones that are merely nice to have. */
const REQUIRED = [
  'yakuman',
  'double_ron',
  'triple_ron',
  'suukaikan',
  'nagashi_mangan',
  'chankan',
  'kyuushu_kyuuhai',
] as const;

const fixtures = loadFixtures();

describe('rare-situation fixtures', () => {
  it('covers every situation the milestone asks for', () => {
    const collected = new Set(fixtures.map((fixture) => fixture.situation));
    expect([...REQUIRED].filter((situation) => !collected.has(situation))).toEqual([]);
  });

  it.each(fixtures.map((fixture) => [fixture.situation, fixture] as const))(
    'replays %s to the same outcome',
    (_situation, fixture) => {
      const { state, events } = replayFixture(fixture);
      expect(
        state.outcome,
        `${fixture.seed} hand ${String(fixture.handIndex)} did not end`,
      ).not.toBeNull();

      const digest = { events, outcome: state.outcome! };
      expect(
        situationsIn(digest).map((entry) => entry.situation),
        `${fixture.situation} no longer occurs in ${fixture.seed}`,
      ).toContain(fixture.situation);
      expect(expectationOf(digest)).toEqual(fixture.expect);
    },
  );

  it('conserves points in every fixture', () => {
    for (const fixture of fixtures) {
      const deltas = fixture.expect.scoreDeltas.reduce((sum, delta) => sum + delta, 0);
      // A riichi stick collected from the table is the only asymmetry, and it is always 1000.
      expect(Math.abs(deltas) % 1000, `${fixture.situation} deltas ${deltas.toString()}`).toBe(0);
    }
  });
});
