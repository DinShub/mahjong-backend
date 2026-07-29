/**
 * The turn clock: a base allowance per decision, plus a reserve the player spends from.
 *
 * Spec: `tasks/backlog.md` M3 → *"Turn clock: 5 s base + 20 s bank, per-seat, bank accounting"*;
 * `docs/06-backend.md` §4 (`TURN_BASE_SECONDS`, `TURN_BANK_SECONDS`).
 *
 * Every decision gets `base` seconds free. Thinking longer than that draws on the seat's reserve,
 * and when the reserve is empty `base` is all there is. That is the Tenhou shape, and the reason
 * for it is that a mahjong turn is usually instant — a tsumogiri — but occasionally the most
 * important decision of the hand, and one flat timeout cannot serve both.
 *
 * **The reserve refills at the start of every hand.** `docs/06-backend.md` fixes the two numbers
 * and says nothing about when the bank resets, and the two readings are very different games: 20 s
 * for a whole hanchan means one long think in East 1 leaves a player on 5 s for the next hour,
 * which punishes the one decision worth thinking about. Per hand, it is a reserve for the hand's
 * hard choice, which is what a reserve is for. `refill()` is called from `hand-start`; moving it to
 * game start is a one-line change if the other reading is preferred.
 *
 * No wall clock of its own: `now` is passed in. The tests drive it with a fake, and the table actor
 * passes `Date.now`.
 */

import { SEATS } from '@contracts/actions.js';
import type { Seat } from '@contracts/actions.js';

export interface ClockConfig {
  baseSeconds: number;
  bankSeconds: number;
}

export interface Deadline {
  /** Server epoch ms — what `Prompt.deadline` carries. */
  at: number;
  /** Whole seconds of reserve the seat still has, for `Prompt.bankRemaining`. */
  bankRemaining: number;
}

export class TurnClock {
  private readonly baseMs: number;
  private readonly bankMs: number;
  private readonly bank: [number, number, number, number];
  /** When the seat's outstanding decision started. `null` when it owes none. */
  private readonly startedAt: (number | null)[] = [null, null, null, null];

  constructor(config: ClockConfig) {
    this.baseMs = Math.max(0, config.baseSeconds) * 1000;
    this.bankMs = Math.max(0, config.bankSeconds) * 1000;
    this.bank = [this.bankMs, this.bankMs, this.bankMs, this.bankMs];
  }

  /** Reset every reserve. Called at `hand-start`. */
  refill(): void {
    for (const seat of SEATS) this.bank[seat] = this.bankMs;
  }

  /** Open a decision for a seat and return when it expires. */
  start(seat: Seat, now: number): Deadline {
    this.startedAt[seat] = now;
    return { at: now + this.baseMs + this.bank[seat], bankRemaining: this.remaining(seat) };
  }

  /**
   * Close a decision and charge the overrun to the reserve.
   *
   * Charging is clamped at the reserve, so a seat that was disconnected for a minute — its timer
   * fired late, or the event loop was busy — does not go negative and does not carry a debt into
   * the next decision. The clock is a courtesy, not an accounting system.
   */
  settle(seat: Seat, now: number): void {
    const startedAt = this.startedAt[seat];
    this.startedAt[seat] = null;
    if (startedAt == null) return;
    const overrun = now - startedAt - this.baseMs;
    if (overrun <= 0) return;
    this.bank[seat] = Math.max(0, this.bank[seat] - overrun);
  }

  /** Drop an outstanding decision without charging for it — a cancelled prompt. */
  cancel(seat: Seat): void {
    this.startedAt[seat] = null;
  }

  /** Whole seconds of reserve left, rounded up so a fraction still reads as "some". */
  remaining(seat: Seat): number {
    return Math.ceil(this.bank[seat] / 1000);
  }

  /** Index === seat, for `PlayerView.clockBank`. */
  snapshot(): number[] {
    return SEATS.map((seat) => this.remaining(seat));
  }
}
