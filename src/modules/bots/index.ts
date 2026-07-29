/**
 * The `bots` module: seat agents and a policy registry.
 *
 * Spec: `docs/06-backend.md` §2 (`bots`); `docs/10-bots.md`.
 *
 * *"Backend responsibility is the `SeatAgent` abstraction and a policy registry; the policies
 * themselves are pluggable."* Nothing in here imports NestJS: M3's `TableService` constructs one
 * registry at boot and hands it down, which is also what lets the headless harness and the soak
 * script use the same code with no framework in the way.
 */

export * from './metrics.js';
export * from './pacing.js';
export * from './policy.js';
export * from './profiles.js';
export * from './seat-agent.js';

export { BaselineV1Policy, baselineV1Factory } from './baseline/index.js';
export { BASELINE_KNOBS, knobsFor } from './baseline/knobs.js';
export type { BaselineKnobs, DangerModel } from './baseline/knobs.js';

import { baselineV1Factory } from './baseline/index.js';
import { BotRegistry } from './policy.js';
import { BASELINE_POLICY_KEY } from './profiles.js';

/**
 * A registry with the policies this build ships.
 *
 * A function rather than a shared constant: `docs/02-architecture.md` §6 rules out module-level
 * mutable state, and a registry is mutable by definition. Every caller that needs one makes one.
 */
export function createDefaultRegistry(): BotRegistry {
  return new BotRegistry().register(BASELINE_POLICY_KEY, baselineV1Factory);
}
