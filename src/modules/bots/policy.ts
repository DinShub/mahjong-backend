/**
 * `BotPolicy` — the seam a smarter bot drops into.
 *
 * Spec: `docs/10-bots.md` §2.
 *
 * The interface is deliberately narrow: a policy is handed the same `PlayerView` a human in that
 * seat would receive, the legal options, and a time budget. It returns a wire `Action`. That is the
 * whole contract, and it is what lets `docs/10-bots.md` §4 promise that a Monte-Carlo policy, a
 * supervised model or a remote RL service all fit here without touching the table.
 *
 * Two properties are load-bearing and must survive any future policy:
 *
 * 1. **A policy sees only a `PlayerView`.** Not `GameState`, not the wall, not the seed. Anything
 *    else and a bot is cheating, and — more practically — it could no longer be run client-side
 *    for a practice mode, or in the separate bot-runner process of `docs/02-architecture.md` §6.
 * 2. **`decide` may be async.** A remote model call must not be a refactor.
 */

import type { Action, BotLevel } from '@contracts/actions.js';
import type { PlayerView } from '@contracts/views.js';

/** Everything a policy is given. */
export interface BotInput {
  /** Exactly what a human in that seat would see — no more. */
  view: PlayerView;
  /** The legal set, already in wire form and stripped of server-only actions. */
  options: readonly Action[];
  /** Wall-clock budget in milliseconds. Exceed it and the table substitutes a safe action. */
  deadlineMs: number;
}

export interface BotPolicy {
  /** Registry key, e.g. `baseline_v1`. */
  readonly key: string;
  readonly level: BotLevel;
  decide(input: BotInput): Promise<Action> | Action;
}

/** Deterministic randomness. `Xoshiro256ss` satisfies it; so does a stub that always returns 0. */
export interface RandomSource {
  /** A uniform integer in `[0, bound)`. */
  nextBelow(bound: number): number;
}

/**
 * How a policy is built.
 *
 * `params` is the `botProfiles.params` blob of `docs/09-database.md` — free-form per policy, so a
 * profile can be retuned in the database without a deploy. `baseline_v1` reads its difficulty
 * knobs from it.
 */
export type PolicyFactory = (options: {
  level: BotLevel;
  params?: Readonly<Record<string, unknown>>;
  rng: RandomSource;
}) => BotPolicy;

export class UnknownPolicyError extends Error {
  constructor(key: string) {
    super(`No bot policy registered under '${key}'`);
  }
}

/**
 * The policy registry.
 *
 * An instance rather than a module-level map, because `docs/02-architecture.md` §6 forbids
 * module-level mutable state: the bot runner is a candidate to become its own process, and a
 * registry that lives in a module is one that cannot be configured per process. The composition
 * root builds one with {@link createDefaultRegistry} and passes it down.
 */
export class BotRegistry {
  private readonly factories = new Map<string, PolicyFactory>();

  /** Registering the same key twice is a wiring bug, not an override. */
  register(key: string, factory: PolicyFactory): this {
    if (this.factories.has(key)) throw new Error(`Bot policy '${key}' is already registered`);
    this.factories.set(key, factory);
    return this;
  }

  has(key: string): boolean {
    return this.factories.has(key);
  }

  /** Registered keys, sorted, for `/health` output and tests. */
  keys(): string[] {
    return [...this.factories.keys()].sort();
  }

  create(
    key: string,
    options: { level: BotLevel; params?: Readonly<Record<string, unknown>>; rng: RandomSource },
  ): BotPolicy {
    const factory = this.factories.get(key);
    if (factory === undefined) throw new UnknownPolicyError(key);
    return factory(options);
  }
}
