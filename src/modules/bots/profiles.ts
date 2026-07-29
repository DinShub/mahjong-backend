/**
 * `botProfiles` — the seeded catalogue of bot identities.
 *
 * Spec: `docs/09-database.md` → `botProfiles`; `docs/10-bots.md` §5.
 *
 * ```ts
 * { _id, key: 'baseline_v1', displayName: 'Bot (Normal)', level: 'easy'|'normal'|'hard',
 *   policy: string, params: object, enabled: boolean }
 * ```
 *
 * The point of the collection is that difficulty can be retuned without a deploy: `params` is the
 * knob blob a policy reads, and `enabled` takes a profile out of matchmaking without deleting the
 * games that reference it. The definitions here are the **seed**; M3's migration upserts them by
 * `key` and never overwrites `params` that an operator has changed.
 */

import type { BotLevel, PlayerInfo, Seat } from '@contracts/actions.js';

import { botPlayerInfo } from '@engine/view.js';

/** One row of `botProfiles`, without the `_id` Mongo adds. */
export interface BotProfile {
  /** Unique key for the *profile*. */
  key: string;
  displayName: string;
  level: BotLevel;
  /** Registry key of the policy implementation — `BotRegistry.create(policy, …)`. */
  policy: string;
  /** Policy-specific knobs. `baseline_v1` reads {@link import('./baseline/knobs.js').BaselineKnobs}. */
  params: Readonly<Record<string, unknown>>;
  enabled: boolean;
}

export const BASELINE_POLICY_KEY = 'baseline_v1';

/**
 * The three v1 profiles.
 *
 * `params` is empty for all three: the level alone selects a knob set (`baseline/knobs.ts`), and
 * shipping the defaults twice — once in code, once in the database — is how the two drift apart.
 * An operator overriding a single knob is exactly what the blob is for.
 */
export const BOT_PROFILES: readonly BotProfile[] = Object.freeze([
  Object.freeze({
    key: 'baseline_v1_easy',
    displayName: 'Bot (Easy)',
    level: 'easy',
    policy: BASELINE_POLICY_KEY,
    params: Object.freeze({}),
    enabled: true,
  }),
  Object.freeze({
    key: 'baseline_v1_normal',
    displayName: 'Bot (Normal)',
    level: 'normal',
    policy: BASELINE_POLICY_KEY,
    params: Object.freeze({}),
    enabled: true,
  }),
  Object.freeze({
    key: 'baseline_v1_hard',
    displayName: 'Bot (Hard)',
    level: 'hard',
    policy: BASELINE_POLICY_KEY,
    params: Object.freeze({}),
    enabled: true,
  }),
]);

/** The enabled profile for a level. Throws rather than silently seating a different difficulty. */
export function profileForLevel(
  level: BotLevel,
  profiles: readonly BotProfile[] = BOT_PROFILES,
): BotProfile {
  const profile = profiles.find((candidate) => candidate.level === level && candidate.enabled);
  if (profile === undefined) throw new RangeError(`No enabled bot profile for level '${level}'`);
  return profile;
}

export function profileByKey(
  key: string,
  profiles: readonly BotProfile[] = BOT_PROFILES,
): BotProfile | undefined {
  return profiles.find((candidate) => candidate.key === key);
}

/**
 * The `PlayerInfo` a bot seat is announced with.
 *
 * Numbered by seat so a table of four bots reads as four players rather than one repeated four
 * times, and never disguised: `isBot` is set, `userId` is `null`, and the level travels with it.
 * `docs/10-bots.md` §5 — *"Never disguise a bot as a human — it destroys trust the first time a
 * player figures it out, and they always do."*
 */
export function botPlayerInfoFor(profile: BotProfile, seat: Seat): PlayerInfo {
  return botPlayerInfo(
    `${profile.displayName} ${String(seat + 1)}`,
    profile.level,
    `bot-${profile.level}`,
  );
}
