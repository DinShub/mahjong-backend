/**
 * Everything a `Table` says to the outside world.
 *
 * Spec: `docs/06-backend.md` §2 (`game` gateway) — *"fan out projected events to sockets"*.
 *
 * The gateway implements this; a test implements a recording version. The table itself owns no
 * socket, no room and no serialisation, which is what lets the whole actor be driven from a
 * scripted action list with no network in the way.
 *
 * **Events leave here unredacted, and the sink projects them.** The alternative — the table
 * projecting per recipient before it hands anything over — was rejected because a seat's
 * *occupant* and a seat's *audience* stop being the same thing the moment a bot takes over a
 * disconnected human's seat: that human is still watching (`docs/05-realtime-protocol.md` §6, *"the
 * human may still rejoin as a spectator of their own seat"*), and so may an actual spectator be.
 * Only the gateway knows who is attached to what. So the redaction rule is stated once, in
 * `project()`, and applied in exactly one place: `GameGateway.fanOut`.
 */

import type { GameEvent, Seat } from '@contracts/actions.js';
import type {
  GameEndedPayload,
  GamePromptCancelledPayload,
  GameWaitsPayload,
  GameStartedPayload,
  PlayerAfkPayload,
  PlayerConnectionPayload,
} from '@contracts/protocol.js';
import type { Prompt, TableState } from '@contracts/views.js';

/**
 * Every method takes the `tableId` it is about.
 *
 * The sink is shared by every table in the process, so "which table is this?" has to be in the
 * message rather than in the receiver's memory of who called last. That sounds obvious; the first
 * version tracked an `emittingTableId` on the gateway and it was wrong the moment two tables
 * emitted inside the same tick.
 */
export interface TableSink {
  /** The pre-game / lobby view changed: seats, ready flags, status. */
  tableState(tableId: string, state: TableState): void;

  started(tableId: string, payload: GameStartedPayload): void;

  /**
   * One engine event, in order, **unredacted**. `seq` is per table and starts at 1; `ts` is for
   * latency display only and is never used for logic.
   */
  event(tableId: string, message: { seq: number; ts: number; event: GameEvent }): void;

  /**
   * A prompt was withdrawn. `docs/05-realtime-protocol.md` §4 — *"someone else's higher-priority
   * call resolved first"* — and also a timeout, or the hand ending underneath it.
   */
  promptCancelled(tableId: string, seat: Seat, payload: GamePromptCancelledPayload): void;

  /**
   * **[M5]** One seat's own waits changed. Delivered to that seat and to nobody else — see
   * `'game:waits'` in `contracts/protocol.ts`.
   */
  waits(tableId: string, seat: Seat, payload: GameWaitsPayload): void;

  ended(tableId: string, payload: GameEndedPayload): void;

  connection(
    tableId: string,
    kind: 'disconnected' | 'reconnected',
    payload: PlayerConnectionPayload,
  ): void;

  afk(tableId: string, payload: PlayerAfkPayload): void;

  /**
   * The table caught an exception it cannot attribute to a client.
   *
   * `docs/06-backend.md` §5: *"the table is put into a `frozen` state that tells clients to resync
   * — a bug MUST NOT take down the process or corrupt the other 999 tables."* The gateway's job is
   * to push a snapshot to everyone attached; nothing more can be done from here.
   */
  frozen(tableId: string, reason: string): void;
}

/** A sink that drops everything. The default, so a `Table` can be built with no transport at all. */
export const NULL_SINK: TableSink = Object.freeze({
  tableState: () => undefined,
  started: () => undefined,
  event: () => undefined,
  promptCancelled: () => undefined,
  waits: () => undefined,
  ended: () => undefined,
  connection: () => undefined,
  afk: () => undefined,
  frozen: () => undefined,
});

/** The prompt half of the seam: where a *human* seat's prompts go. Implemented by the gateway. */
export type { SeatTransport } from '@modules/bots/seat-agent.js';

/** Records everything, in order. What the table-actor tests assert against. */
export class RecordingSink implements TableSink {
  readonly states: TableState[] = [];
  readonly starts: GameStartedPayload[] = [];
  readonly events: { seq: number; ts: number; event: GameEvent }[] = [];
  readonly cancellations: { seat: Seat; payload: GamePromptCancelledPayload }[] = [];
  readonly waitUpdates: { seat: Seat; payload: GameWaitsPayload }[] = [];
  readonly ends: GameEndedPayload[] = [];
  readonly connections: { kind: string; payload: PlayerConnectionPayload }[] = [];
  readonly afks: PlayerAfkPayload[] = [];
  readonly freezes: string[] = [];

  tableState(_tableId: string, state: TableState): void {
    this.states.push(state);
  }
  started(_tableId: string, payload: GameStartedPayload): void {
    this.starts.push(payload);
  }
  event(_tableId: string, message: { seq: number; ts: number; event: GameEvent }): void {
    this.events.push(message);
  }
  waits(_tableId: string, seat: Seat, payload: GameWaitsPayload): void {
    this.waitUpdates.push({ seat, payload });
  }
  promptCancelled(_tableId: string, seat: Seat, payload: GamePromptCancelledPayload): void {
    this.cancellations.push({ seat, payload });
  }
  ended(_tableId: string, payload: GameEndedPayload): void {
    this.ends.push(payload);
  }
  connection(
    _tableId: string,
    kind: 'disconnected' | 'reconnected',
    payload: PlayerConnectionPayload,
  ): void {
    this.connections.push({ kind, payload });
  }
  afk(_tableId: string, payload: PlayerAfkPayload): void {
    this.afks.push(payload);
  }
  frozen(_tableId: string, reason: string): void {
    this.freezes.push(reason);
  }

  /** Every `Prompt` a seat was given, in order. Populated by {@link RecordingSink.transportFor}. */
  readonly prompts: Prompt[] = [];

  /** A `SeatTransport` that records prompts for `seat` into {@link RecordingSink.prompts}. */
  transportFor(): { sendPrompt: (prompt: Prompt) => void; sendEvent: () => void } {
    return {
      sendPrompt: (prompt: Prompt) => {
        this.prompts.push(prompt);
      },
      sendEvent: () => undefined,
    };
  }
}
