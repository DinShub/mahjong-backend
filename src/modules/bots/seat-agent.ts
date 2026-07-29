/**
 * `SeatAgent` — the abstraction that makes a seat's occupant irrelevant to the table.
 *
 * Spec: `docs/10-bots.md` §1; `docs/02-architecture.md` §2; `docs/06-backend.md` §2 (`tables`).
 *
 * The Table pushes prompts and events at four agents and never asks what kind they are. A
 * `HumanSeat` forwards to a socket; a `BotSeat` calls a policy. Both answer the same way — by
 * enqueuing an action back at the table — so a bot decision travels the same code path as a human
 * click: same validation, same ordering, same `promptId` check. That is the property that keeps
 * "no bot-mode branches in the table logic" true, and it is worth more than any policy.
 *
 * Agents hold **no game state**. Everything they need arrives in the push. That is what makes
 * {@link SeatRoster.replaceAgent} a pointer swap that can happen mid-hand.
 */

import { wireActionKey } from '@engine/view.js';
import type { Action, GameEvent, Seat } from '@contracts/actions.js';
import type { PlayerView, Prompt } from '@contracts/views.js';

import { NULL_BOT_METRICS } from './metrics.js';
import type { BotMetrics } from './metrics.js';
import { DEFAULT_PACING, decisionDelayMs } from './pacing.js';
import type { PacingConfig } from './pacing.js';
import type { BotPolicy, RandomSource } from './policy.js';

export interface SeatAgent {
  readonly seat: Seat;
  readonly kind: 'human' | 'bot';

  /** The table pushes a prompt; the agent eventually enqueues an action. */
  onPrompt(prompt: Prompt, view: PlayerView): void;

  /** Public/projected events, for agents that keep their own model of the game. */
  onEvent(event: GameEvent, view: PlayerView): void;

  /** Table is tearing down or the seat is being replaced. */
  dispose(): void;
}

/** What an agent hands back. Shaped like the `game:action` payload a human's socket would send. */
export interface SeatAnswer {
  seat: Seat;
  /** The prompt being answered. A stale one is rejected by the table, exactly as for a human. */
  promptId: string;
  action: Action;
}

/** The table's `enqueue`. Must never throw — a policy bug is not the table's problem. */
export type AnswerSink = (answer: SeatAnswer) => void;

/** Where a human seat's prompts and events go. Implemented by the gateway in M3. */
export interface SeatTransport {
  sendPrompt(prompt: Prompt, view: PlayerView): void;
  sendEvent(event: GameEvent, view: PlayerView): void;
  close?(): void;
}

/**
 * A seat backed by a person.
 *
 * It forwards and waits. The answer does not come back through this object at all — it arrives on
 * the socket and goes straight to `Table.enqueue`, which is why a human seat needs no sink and
 * holds no promise.
 */
export class HumanSeat implements SeatAgent {
  readonly kind = 'human' as const;

  constructor(
    readonly seat: Seat,
    private readonly transport: SeatTransport,
  ) {}

  onPrompt(prompt: Prompt, view: PlayerView): void {
    this.transport.sendPrompt(prompt, view);
  }

  onEvent(event: GameEvent, view: PlayerView): void {
    this.transport.sendEvent(event, view);
  }

  dispose(): void {
    this.transport.close?.();
  }
}

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

/** A cancellable wait. Injected so the harness and the load test can run without real time. */
export interface Timers {
  delay(ms: number): { promise: Promise<void>; cancel: () => void };
}

export const REAL_TIMERS: Timers = Object.freeze({
  delay(ms: number) {
    let handle: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<void>((resolve) => {
      handle = setTimeout(resolve, ms);
    });
    return {
      promise,
      cancel: (): void => {
        if (handle !== undefined) clearTimeout(handle);
      },
    };
  },
});

/** Every wait resolves on the next microtask. Deterministic, and a soak runs at full speed. */
export const INSTANT_TIMERS: Timers = Object.freeze({
  delay() {
    return { promise: Promise.resolve(), cancel: (): void => undefined };
  },
});

export interface BotSeatDeps {
  /** Where answers go — the table's queue. */
  submit: AnswerSink;
  rng: RandomSource;
  pacing?: PacingConfig;
  timers?: Timers;
  metrics?: BotMetrics;
  /** Wall-clock budget handed to the policy, and the point at which the seat answers for it. */
  decisionBudgetMs?: number;
  now?: () => number;
  /** Called on every fallback. The table logs it with `tableId`/`seat`. */
  onFallback?: (detail: { seat: Seat; reason: string; error?: unknown }) => void;
}

/** Matches the turn clock's base of 5 s (`docs/06-backend.md` §4, `TURN_BASE_SECONDS`). */
export const DEFAULT_DECISION_BUDGET_MS = 5_000;

const TIMED_OUT = Symbol('bot-timeout');

/**
 * A seat backed by a policy.
 *
 * Everything hard about this class is failure handling. `docs/10-bots.md` §2: *"If a policy exceeds
 * `deadlineMs` or throws, the Table substitutes the safe fallback (`pass`, or `auto-discard`) and
 * logs it. A bot bug must never stall a table."* So a decision can end four ways — answered,
 * timed out, thrown, or answered with something illegal — and three of them submit
 * {@link safeFallback} and record a metric. A table never waits on a bot for longer than its budget.
 */
export class BotSeat implements SeatAgent {
  readonly kind = 'bot' as const;

  private disposed = false;
  /** Incremented on every prompt; a decision whose token is stale is dropped on arrival. */
  private token = 0;
  private inFlight: Promise<void> = Promise.resolve();

  constructor(
    readonly seat: Seat,
    readonly policy: BotPolicy,
    private readonly deps: BotSeatDeps,
  ) {}

  onPrompt(prompt: Prompt, view: PlayerView): void {
    if (this.disposed) return;
    const token = ++this.token;
    // Deliberately not awaited: `onPrompt` returns immediately so the table's drain loop is never
    // blocked by a seat. `whenIdle()` is how a test or a headless harness waits for the answer.
    //
    // The `catch` is the last net. `decide` handles every failure a *policy* can produce, so
    // reaching here means the seat itself broke — and an un-awaited promise that rejects takes the
    // process down with it, which is exactly the "one bad seat kills nine hundred other tables"
    // outcome `docs/06-backend.md` §5 rules out.
    this.inFlight = this.decide(prompt, view, token).catch((error: unknown) => {
      (this.deps.metrics ?? NULL_BOT_METRICS).fallback(this.policy.key, 'error');
      this.deps.onFallback?.({ seat: this.seat, reason: 'seat-crash', error });
    });
  }

  /** The baseline policy is stateless, so events are ignored. A model-based policy would fold them. */
  onEvent(): void {
    /* no-op */
  }

  dispose(): void {
    this.disposed = true;
    this.token++;
  }

  /** Resolves once the current decision (if any) has been submitted or abandoned. */
  whenIdle(): Promise<void> {
    return this.inFlight;
  }

  private async decide(prompt: Prompt, view: PlayerView, token: number): Promise<void> {
    const {
      submit,
      rng,
      pacing = DEFAULT_PACING,
      timers = REAL_TIMERS,
      metrics = NULL_BOT_METRICS,
      decisionBudgetMs = DEFAULT_DECISION_BUDGET_MS,
      now = Date.now,
    } = this.deps;

    const options = prompt.options;
    if (options.length === 0) return;

    const paceMs = decisionDelayMs(options, rng, pacing);
    if (paceMs > 0) await timers.delay(paceMs).promise;
    if (this.isStale(token)) return;

    const started = now();
    const budget = Math.max(0, decisionBudgetMs - paceMs);
    const deadline = timers.delay(budget);
    let answer: Action;

    try {
      const timedOut: Promise<typeof TIMED_OUT> = deadline.promise.then(() => TIMED_OUT);
      const decided = await Promise.race<Action | typeof TIMED_OUT>([
        Promise.resolve(this.policy.decide({ view, options, deadlineMs: budget })),
        timedOut,
      ]);
      if (this.isStale(token)) return;

      if (decided === TIMED_OUT) {
        metrics.fallback(this.policy.key, 'timeout');
        this.deps.onFallback?.({ seat: this.seat, reason: 'timeout' });
        answer = safeFallback(options);
      } else if (!isOffered(decided, options)) {
        metrics.fallback(this.policy.key, 'illegal');
        this.deps.onFallback?.({ seat: this.seat, reason: 'illegal' });
        answer = safeFallback(options);
      } else {
        metrics.decision(this.policy.key, now() - started);
        answer = decided;
      }
    } catch (error) {
      if (this.isStale(token)) return;
      metrics.fallback(this.policy.key, 'error');
      this.deps.onFallback?.({ seat: this.seat, reason: 'error', error });
      answer = safeFallback(options);
    } finally {
      deadline.cancel();
    }

    submit({ seat: this.seat, promptId: prompt.promptId, action: answer });
  }

  /** A newer prompt (or disposal) has superseded this decision, so its answer is worthless. */
  private isStale(token: number): boolean {
    return this.disposed || token !== this.token;
  }
}

/** Whether an action is one of the offered options, compared the way the table compares them. */
export function isOffered(action: Action, options: readonly Action[]): boolean {
  const key = wireActionKey(action);
  return options.some((option) => wireActionKey(option) === key);
}

/**
 * What the table does when a policy cannot answer for itself.
 *
 * `pass` where passing is allowed — declining a call costs nothing. Otherwise `auto-discard`, the
 * table's tsumogiri stand-in, which is deliberately *not* in `options`: it is generated by the
 * table on a timeout and resolved by the engine, so it is always available to a discard prompt.
 */
export function safeFallback(options: readonly Action[]): Action {
  if (options.some((option) => option.type === 'pass')) return { type: 'pass' };
  if (options.some((option) => option.type === 'discard')) return { type: 'auto-discard' };
  // Unreachable for any prompt the engine issues — every window offers a pass and every turn
  // offers a discard — but a prompt is untrusted input here, and stalling is worse than guessing.
  return options[0] ?? { type: 'pass' };
}

// ---------------------------------------------------------------------------
// The roster
// ---------------------------------------------------------------------------

export type SeatAgents = [SeatAgent, SeatAgent, SeatAgent, SeatAgent];

/**
 * The four agents of a table, and the swap operation.
 *
 * `docs/10-bots.md` §1 makes seat swapping first-class: it is what powers bot-filled tables,
 * disconnect grace, AFK takeover and a human reclaiming their seat. Because an agent holds no game
 * state, the swap is a pointer change plus — optionally — re-pushing the decision the outgoing
 * agent still owed, so a bot answers the prompt a disconnected human left open rather than the
 * table waiting out a clock nobody is watching.
 *
 * M3's `Table` owns one of these. It lives here because the invariants are about agents.
 */
export class SeatRoster {
  private readonly agents: SeatAgents;

  constructor(agents: SeatAgents) {
    for (const [index, agent] of agents.entries()) {
      if (agent.seat !== index) {
        throw new RangeError(`Agent for seat ${String(index)} reports seat ${String(agent.seat)}`);
      }
    }
    this.agents = [...agents] as SeatAgents;
  }

  get(seat: Seat): SeatAgent {
    return this.agents[seat];
  }

  all(): readonly SeatAgent[] {
    return this.agents;
  }

  /**
   * Swap the occupant of one seat, disposing the outgoing agent and returning it.
   *
   * `outstanding` is the prompt that seat still owes an answer to, if any. Passing it is what makes
   * a mid-hand takeover seamless: the new agent is asked the same question, with the same
   * `promptId`, so whichever of them answers first wins and the loser is rejected as stale.
   */
  replaceAgent(
    seat: Seat,
    agent: SeatAgent,
    outstanding?: { prompt: Prompt; view: PlayerView },
  ): SeatAgent {
    if (agent.seat !== seat) {
      throw new RangeError(`Agent for seat ${String(seat)} reports seat ${String(agent.seat)}`);
    }
    const previous = this.agents[seat];
    this.agents[seat] = agent;
    previous.dispose();
    if (outstanding !== undefined) agent.onPrompt(outstanding.prompt, outstanding.view);
    return previous;
  }

  dispose(): void {
    for (const agent of this.agents) agent.dispose();
  }
}
