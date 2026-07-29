/**
 * What a `Table` needs from storage, and nothing else.
 *
 * Spec: `docs/06-backend.md` §3 (*"Persistence during play"*); `docs/09-database.md` →
 * *"Write strategy"*.
 *
 * The table calls these four methods and never sees a repository. Two of them are `await`ed and two
 * are not, and which is which is the whole design:
 *
 * - `record()` is fire-and-forget. It is called after every action, on the hot path, and a table
 *   that waited for Atlas between a discard and the call window would play at the speed of the
 *   network.
 * - `handEnded()` and `gameEnded()` are awaited. *"Flushes are `await`ed at hand boundaries (so a
 *   crash loses at most a partial hand, which replay recovers)"*.
 *
 * {@link NULL_PERSISTENCE} is the default, so a table can be built and driven with no database at
 * all — which is how every table-actor test runs.
 */

import type { GameLength, PlayerInfo, RuleConfig } from '@contracts/actions.js';
import type { GameEvent, Placement } from '@contracts/actions.js';
import type { GameHandRecord, LoggedAction } from '@infra/mongo/records.js';

export interface GameStartInput {
  tableId: string;
  config: RuleConfig;
  length: GameLength;
  seedHash: string;
  isPrivate: boolean;
  /** Index === seat. `userId` is `null` for a bot. */
  players: { userId: string | null; info: PlayerInfo }[];
}

export interface GameEndInput {
  placements: Placement[];
  seed: string;
  /** Index === seat. */
  disconnects: number[];
  /** Index === seat. */
  afkTakeover: boolean[];
}

export interface TablePersistence {
  /** Insert the `games` document. Returns its id, or `null` when persistence is disabled. */
  gameStarted(input: GameStartInput): Promise<string | null>;

  /** Buffer events and actions. Never awaited — see the header. */
  record(
    gameId: string,
    events: { seq: number; event: GameEvent }[],
    actions: LoggedAction[],
  ): void;

  /** Flush the buffer and append the hand summary. Awaited at the hand boundary. */
  handEnded(gameId: string, hand: GameHandRecord): Promise<void>;

  /** Flush, then the game-end transaction. Awaited before `game:ended` reaches a client. */
  gameEnded(gameId: string, input: GameEndInput): Promise<void>;
}

export const NULL_PERSISTENCE: TablePersistence = Object.freeze({
  gameStarted: () => Promise.resolve(null),
  record: () => undefined,
  handEnded: () => Promise.resolve(),
  gameEnded: () => Promise.resolve(),
});
