/**
 * Replay a persisted action log back into a `GameState`.
 *
 * Spec: `docs/06-backend.md` §3 (*"Crash recovery"*); `tasks/backlog.md` M1 → *"`fold(events) ===
 * state` replay equivalence — **not built.** … a real event folder is a second engine and belongs
 * with M3's crash recovery, which is what actually needs it"*.
 *
 * **This is not an event folder, and that is the point.** Folding events into a state means writing
 * a second implementation of the rules, which would then have to be held to the same 12 009-hand
 * conformance gate as the first, and would diverge from it on the day someone fixed a bug in only
 * one. Replaying *actions* runs the one engine that is already gated, and determinism — same seed
 * plus same actions ⇒ identical state *and* identical events (M1) — makes the result exact rather
 * than approximate.
 *
 * The persisted events are still used, as a **check**: {@link replayGame} regenerates them and
 * compares. A mismatch means the log and the engine disagree, which is a game that must not be
 * resumed, and `RecoveryService` marks it `abandoned` rather than guessing.
 *
 * The loop below is `Table.advance()` with the decisions already made — the same rule about when a
 * new hand starts, because it has to be.
 */

import type { GameEvent, PlayerInfo, RuleConfig } from '@contracts/actions.js';
import {
  applyAction,
  createGameState,
  finalPlacements,
  seedHash,
  startHand,
} from '@engine/index.js';
import type { GameState } from '@engine/index.js';
import type { LoggedAction } from '@infra/mongo/records.js';

export interface ReplayInput {
  seed: string;
  config: RuleConfig;
  players: readonly PlayerInfo[];
  actions: readonly LoggedAction[];
}

export interface ReplayResult {
  state: GameState;
  /** Every event the replay produced, in order — directly comparable with the persisted log. */
  events: GameEvent[];
  /** The events since the last `hand-start`, which is what the table's per-hand counters need. */
  handEvents: GameEvent[];
  /** How many actions were applied before something threw. Equal to `actions.length` on success. */
  applied: number;
  /** Non-null when an action could not be applied — the log and the engine disagree. */
  error: string | null;
}

/** Whether a finished hand should roll into the next one. The table's rule, stated once. */
function shouldStartNextHand(state: GameState): boolean {
  return state.phase === 'hand-end' && !state.gameOver;
}

/**
 * Rebuild a game from its seed and its actions.
 *
 * Never throws: a log that cannot be replayed is a *result*, not an exception, because the caller's
 * response is to abandon the game rather than to fail the boot.
 */
export function replayGame(input: ReplayInput): ReplayResult {
  const state = createGameState(input.seed, input.config);
  const events: GameEvent[] = [
    {
      t: 'game-start',
      config: input.config,
      players: [...input.players],
      seedHash: seedHash(input.seed),
      seed: input.seed,
    },
  ];

  let handStart = events.length;
  const openHand = (): void => {
    handStart = events.length;
    events.push(...startHand(state));
  };
  openHand();

  let applied = 0;
  for (const entry of input.actions) {
    try {
      if (shouldStartNextHand(state)) openHand();
      events.push(...applyAction(state, entry.seat, entry.action));
      applied += 1;
    } catch (error) {
      return {
        state,
        events,
        handEvents: events.slice(handStart),
        applied,
        error: `action ${String(applied)} (seat ${String(entry.seat)}, ${entry.action.type}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }

  // A log that ends exactly on a hand boundary: the next hand was dealt but nothing was logged
  // against it yet, because the table deals as part of advancing rather than as an action.
  if (shouldStartNextHand(state)) openHand();
  if (state.gameOver) {
    events.push({ t: 'game-end', placements: finalPlacements(state), seed: input.seed });
  }

  return { state, events, handEvents: events.slice(handStart), applied, error: null };
}

/**
 * Compare a replay against the events that were persisted.
 *
 * Only the *stored* prefix is compared: a crash can lose the tail of a buffer that was never
 * flushed, and losing the last few events of an unfinished hand is exactly the case recovery
 * exists for. What must match is everything the log does contain.
 */
export function eventsAgree(
  replayed: readonly GameEvent[],
  persisted: readonly unknown[],
): { agrees: boolean; divergedAt: number | null } {
  const limit = Math.min(replayed.length, persisted.length);
  for (let index = 0; index < limit; index++) {
    if (JSON.stringify(replayed[index]) !== JSON.stringify(persisted[index])) {
      return { agrees: false, divergedAt: index };
    }
  }
  // The replay may run *ahead* of the log (unflushed tail) but must never fall behind it: fewer
  // events than were stored means the actions do not account for what the game already emitted.
  return replayed.length >= persisted.length
    ? { agrees: true, divergedAt: null }
    : { agrees: false, divergedAt: replayed.length };
}
