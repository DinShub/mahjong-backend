/**
 * Per-seat redaction.
 *
 * Spec: `docs/03-domain-model.md` §6.
 *
 * Every event passes through here before it leaves the server. The rule the whole design rests on:
 * **a viewer's projection contains no concealed tile belonging to anyone else.** The property test
 * in `project.spec.ts` asserts exactly that over random games, because a leak here is invisible in
 * normal play and fatal in ranked play.
 *
 * A `null` viewer is a spectator: same treatment as a player who holds no seat.
 *
 * **[M5 addition] Why this lives in `contracts/` rather than in the engine.** It began in
 * `engine/`, where it was only ever used on the way out of the server. M5's replay viewer needs it
 * on the other side: `GET /replays/:gameId` serves the **unredacted** log of a finished game (once
 * a game is over there is nothing left to hide, and the alternative is shipping five projections of
 * the same log so the seat switcher has something to switch to), and the client redacts it locally
 * to answer *"what did seat 2 see?"*. Re-declaring the rule in the frontend would put the one
 * function that decides what is secret in two places; syncing it means the client redacts with the
 * server's own code, drift-checked by CI like every other contract. It imports nothing but its
 * siblings, so the move costs `contracts/` none of its isolation.
 */
import type { GameEvent, Seat } from './actions.js';
import type { TileStr } from './tiles.js';
/** `null` = spectator. */
export type Viewer = Seat | null;
/**
 * Redact one event for one viewer.
 *
 * Returns a copy; the caller's event is never mutated, so the same event can be projected for four
 * seats and a spectator without any of them seeing another's edit.
 */
export declare function project(event: GameEvent, viewer: Viewer): GameEvent;
/** Project a whole log for one viewer — the shape `game:snapshot` and the replay viewer want. */
export declare function projectAll(events: readonly GameEvent[], viewer: Viewer): GameEvent[];
/**
 * Every `TileStr` a projected event discloses.
 *
 * Used by the leak property test and by dev assertions. Melds, discards and indicators are public
 * by design, so they are listed too and the test filters to what should have stayed hidden.
 */
export declare function disclosedTiles(event: GameEvent): TileStr[];
/** Tiles a projected `hand-start` or `draw` reveals about a **specific** seat's concealed hand. */
export declare function concealedTilesRevealed(event: GameEvent, seat: Seat): TileStr[];
