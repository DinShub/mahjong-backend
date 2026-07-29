/**
 * Four bots play whole games, with every engine assertion on.
 *
 * Spec: `tasks/backlog.md` M2 → "Headless harness: N bot hanchans with assertions on".
 *
 * The engine's own invariants (tile conservation, score conservation, hand sizes) run inside
 * `applyAction` outside production, so any corruption fails the game rather than this file. What is
 * asserted here is everything *above* the engine: that the seam works, that no seat ever needs the
 * table to answer for it, that the games actually finish, and that the policy is not quietly
 * playing badly in the ways that would not otherwise show up.
 *
 * `npm run bots:soak` is the same harness with three more zeroes.
 */

import { describe, expect, it } from 'vitest';

import { SEATS } from '@contracts/actions.js';
import type { Action } from '@contracts/actions.js';

import type { PlayerView } from '@contracts/views.js';

import { BotRegistry, HumanSeat, baselineV1Factory } from '@modules/bots/index.js';

import { playHanchan } from './harness.js';
import type { GameSummary } from './harness.js';

const SEEDS = ['m2-1', 'm2-2', 'm2-3', 'm2-4', 'm2-5', 'm2-6'];

const games: GameSummary[] = [];
for (const seed of SEEDS) games.push(await playHanchan({ seed, deliverEvents: seed === 'm2-1' }));

const total = games.reduce(
  (sum, game) => ({
    hands: sum.hands + game.stats.hands,
    actions: sum.actions + game.stats.actions,
    agari: sum.agari + game.stats.agari,
    riichi: sum.riichi + game.stats.riichi,
    calls: sum.calls + game.stats.calls,
    openTenpai: sum.openTenpai + game.stats.openTenpai,
    openYakulessTenpai: sum.openYakulessTenpai + game.stats.openYakulessTenpai,
  }),
  { hands: 0, actions: 0, agari: 0, riichi: 0, calls: 0, openTenpai: 0, openYakulessTenpai: 0 },
);

describe('bot hanchans', () => {
  it('finishes every game', () => {
    expect(games).toHaveLength(SEEDS.length);
    for (const game of games) {
      // Two is the floor rather than four: a big enough hand busts a seat, and tobi ends the game
      // wherever it falls (`docs/01-ruleset.md` §3). One of these seeds does exactly that.
      expect(game.stats.hands).toBeGreaterThanOrEqual(2);
      expect(game.placements.map((placement) => placement.place)).toEqual([1, 2, 3, 4]);
    }
    expect(total.hands).toBeGreaterThan(30);
  });

  it('conserves points across every game', () => {
    for (const game of games) {
      const total = game.scores.reduce((sum, score) => sum + score, 0);
      expect(total).toBeLessThanOrEqual(100_000);
      // Sticks left on the table are the only place the missing points can be.
      expect(total % 1000).toBe(0);
      const net = game.placements.reduce((sum, placement) => sum + placement.netScore, 0);
      expect(Math.abs(net)).toBeLessThan(0.05);
    }
  });

  it('never needs the table to answer for a bot', () => {
    for (const game of games) {
      expect([...game.metrics.fallbacks]).toEqual([]);
      expect(game.stats.rejected).toBe(0);
      expect(game.metrics.decisions).toBeGreaterThan(50);
    }
  });

  it('is deterministic: the same seed replays exactly', async () => {
    const first = games[0]!;
    const again = await playHanchan({ seed: SEEDS[0]!, deliverEvents: true });
    expect(again.events).toEqual(first.events);
    expect(again.scores).toEqual(first.scores);
  });

  it('plays a recognisable game rather than tsumogiri', () => {
    // A table of four bots that never riichi, never call and never win is a table of four bots
    // that are not playing. These bounds are loose on purpose — they catch a policy that has
    // stopped doing something entirely, not a policy that got slightly worse.
    expect(total.agari).toBeGreaterThan(total.hands * 0.3);
    expect(total.riichi).toBeGreaterThan(0);
    expect(total.calls).toBeGreaterThan(0);
    expect(total.actions / total.hands).toBeGreaterThan(40);
  });

  it('rarely leaves an open hand yakuless', () => {
    // `docs/10-bots.md` §3: never call in a way that leaves the hand yakuless. A hand can still
    // drift into one after a call that was correct when it was made, so this is a rate, not zero.
    expect(total.openTenpai).toBeGreaterThan(0);
    expect(total.openYakulessTenpai / total.openTenpai).toBeLessThan(0.15);
  });
});

describe('the seam', () => {
  it('emits a whole game log, projected for every seat as it goes', () => {
    const game = games[0]!;
    expect(game.events[0]!.t).toBe('game-start');
    expect(game.events.at(-1)!.t).toBe('game-end');
    expect(game.events.filter((event) => event.t === 'hand-start')).toHaveLength(game.stats.hands);
    for (const seat of SEATS) {
      expect(game.placements.some((placement) => placement.seat === seat)).toBe(true);
    }
  });

  it('never shows a policy anything the seat could not see', async () => {
    // `docs/10-bots.md` §2, the hard rule: "a bot receives exactly the `PlayerView` a human would.
    // It does not get the wall, other hands, ura-dora, or the seed." Checked over a whole game, on
    // every view handed to every decision, because a leak here is invisible in normal play.
    const seen: PlayerView[] = [];
    const registry = new BotRegistry().register('spy', (options) => {
      const inner = baselineV1Factory(options);
      return {
        key: 'spy',
        level: options.level,
        decide: (input): Action | Promise<Action> => {
          seen.push(input.view);
          return inner.decide(input);
        },
      };
    });

    const seed = 'spy-1';
    await playHanchan({ seed, registry, policyKey: 'spy', deliverEvents: false });
    expect(seen.length).toBeGreaterThan(100);

    for (const view of seen) {
      for (const player of view.players) {
        if (player.seat === view.mySeat || player.isTenpaiRevealed) continue;
        expect(player.hand).toBeNull();
        expect(player.drawn).toBeNull();
      }
      // The seed is the wall — anything holding it can compute every future draw.
      expect(JSON.stringify(view)).not.toContain(seed);
    }
  });

  it('does not care whether a seat is a person', async () => {
    // `docs/02-architecture.md` §2: "The Table does not know or care which." A `HumanSeat` forwards
    // to a transport and the answer arrives from outside; here the transport is a client that
    // always takes the first option it is offered. Nothing about the loop changes.
    const prompts: number[] = [];
    const game = await playHanchan({
      seed: 'human-1',
      deliverEvents: false,
      agentFor: (seat, deps) =>
        seat === 2
          ? new HumanSeat(seat, {
              sendPrompt: (prompt) => {
                prompts.push(prompt.options.length);
                deps.submit({ seat, promptId: prompt.promptId, action: prompt.options[0]! });
              },
              sendEvent: () => undefined,
            })
          : null,
    });

    expect(prompts.length).toBeGreaterThan(20);
    expect(game.stats.rejected).toBe(0);
    expect(game.placements).toHaveLength(4);
  });

  it('finishes the game even when the policy is broken', async () => {
    // `docs/10-bots.md` §2: "A bot bug must never stall a table." Every third decision throws;
    // the table answers for the seat and the hanchan still completes.
    let calls = 0;
    const registry = new BotRegistry().register('flaky', ({ level }) => ({
      key: 'flaky',
      level,
      decide: (input): Action => {
        calls++;
        if (calls % 3 === 0) throw new Error('policy bug');
        return input.options[0]!;
      },
    }));

    const game = await playHanchan({
      seed: 'flaky-1',
      registry,
      policyKey: 'flaky',
      deliverEvents: false,
    });

    expect(game.stats.hands).toBeGreaterThan(0);
    expect(game.metrics.fallbacks.get('error')).toBeGreaterThan(0);
    expect(game.placements).toHaveLength(4);
  });
});
