/**
 * The headless bot harness: four `SeatAgent`s play whole games with every assertion on.
 *
 * Spec: `tasks/backlog.md` M2 → "Headless harness: N bot hanchans with assertions on";
 * `docs/10-bots.md` §6 — *"The most valuable near-term use of bots is not opponents — it's
 * coverage."*
 *
 * This is **not** M3's `Table`. It has no clock, no queue, no sockets and no persistence; what it
 * does have is the part that matters for coverage — it talks to seats exclusively through
 * `SeatAgent`, hands them nothing but a `Prompt` and a `PlayerView`, and puts their answers back
 * through the same wire-action resolution a socket payload will go through. If a bot can play a
 * hanchan here, the only thing M3 adds is the transport.
 *
 * Determinism is the other requirement: same seed in, same game out, including the bots' own
 * randomness. A soak failure is worth nothing if it cannot be replayed.
 */

import { SEATS, STANDARD_RULES } from '@contracts/actions.js';
import type {
  BotLevel,
  GameEvent,
  Placement,
  PlayerInfo,
  RuleConfig,
  RyuukyokuReason,
  Seat,
} from '@contracts/actions.js';
import { project } from '@contracts/project.js';
import type { PlayerView, Prompt } from '@contracts/views.js';

import {
  applyAction,
  buildPlayerView,
  createGameState,
  evaluateWin,
  finalPlacements,
  handWaits,
  legalActions,
  promptOptions,
  prng,
  resolveEngineAction,
  seedHash,
  startHand,
} from '@engine/index.js';
import type { EngineAction, GameState, HandOutcome } from '@engine/index.js';
import {
  BotSeat,
  INSTANT_PACING,
  INSTANT_TIMERS,
  InMemoryBotMetrics,
  REAL_TIMERS,
  SeatRoster,
  botPlayerInfoFor,
  createDefaultRegistry,
  profileForLevel,
  safeFallback,
} from '@modules/bots/index.js';
import type {
  PacingConfig,
  SeatAgent,
  AnswerSink,
  SeatAnswer,
  Timers,
  BotRegistry,
} from '@modules/bots/index.js';

export interface BotTableOptions {
  /** Drives the wall, and — with a different suffix — each bot's own randomness. */
  seed: string;
  config?: RuleConfig;
  /** Index === seat. Defaults to four `normal` bots. */
  levels?: readonly BotLevel[];
  registry?: BotRegistry;
  policyKey?: string;
  pacing?: PacingConfig;
  timers?: Timers;
  metrics?: InMemoryBotMetrics;
  /**
   * Push projected events to the agents. On by default because it is part of the seam; the soak
   * turns it off, since `baseline_v1` is stateless and four view builds per event is its single
   * biggest cost.
   */
  deliverEvents?: boolean;
  /** Called as each hand ends, with that hand's events. The state is reused — read it now. */
  onHandEnd?: (record: HandRecord) => void;
  maxHands?: number;
  /** Runaway guard: a hand is ~70 draws plus calls. */
  maxActionsPerHand?: number;
  /** How long to wait for an agent to answer a prompt before failing the game. */
  answerTimeoutMs?: number;
  /**
   * Seat something other than a `BotSeat`. Return `null` for the default.
   *
   * The table is supposed not to know what kind of thing occupies a seat
   * ([02 §2](../../../docs/02-architecture.md)), and the only way to show that is to put something
   * else there and watch the game finish — see the `HumanSeat` case in `harness.test.ts`.
   */
  agentFor?: (seat: Seat, deps: AgentDeps) => SeatAgent | null;
}

/** What a custom agent needs from the table to answer at all. */
export interface AgentDeps {
  submit: AnswerSink;
  metrics: InMemoryBotMetrics;
  timers: Timers;
}

export interface HandRecord {
  handIndex: number;
  round: number;
  kyoku: number;
  honba: number;
  dealer: Seat;
  riichiSticks: number;
  /** Every event this hand produced, unprojected. */
  events: GameEvent[];
  /**
   * Every action applied this hand, in order.
   *
   * With the seed and the game-scoped state at `hand-start`, this replays the hand exactly — which
   * is what makes a collected fixture independent of the policy that found it.
   */
  actions: readonly AppliedAction[];
  outcome: HandOutcome;
  scoresBefore: readonly number[];
  /** The live state, at `hand-end`. Valid only during the callback. */
  state: GameState;
}

export interface AppliedAction {
  seat: Seat;
  action: EngineAction;
}

export interface GameStats {
  hands: number;
  actions: number;
  agari: number;
  tsumo: number;
  ron: number;
  doubleRon: number;
  riichi: number;
  calls: number;
  kans: number;
  chankan: number;
  yakuman: number;
  nagashi: number;
  /** Open hands that reached tenpai at an exhaustive draw. */
  openTenpai: number;
  /** …of which could not have won on any of their waits. The rule most easily broken. */
  openYakulessTenpai: number;
  ryuukyoku: Record<RyuukyokuReason, number>;
  /** Answers the harness had to reject: a policy naming something that was not offered. */
  rejected: number;
}

export interface GameSummary {
  seed: string;
  placements: Placement[];
  scores: readonly number[];
  stats: GameStats;
  metrics: InMemoryBotMetrics;
  events: GameEvent[];
}

function emptyStats(): GameStats {
  return {
    hands: 0,
    actions: 0,
    agari: 0,
    tsumo: 0,
    ron: 0,
    doubleRon: 0,
    riichi: 0,
    calls: 0,
    kans: 0,
    chankan: 0,
    yakuman: 0,
    nagashi: 0,
    openTenpai: 0,
    openYakulessTenpai: 0,
    ryuukyoku: {
      exhaustive: 0,
      kyuushu_kyuuhai: 0,
      suufon_renda: 0,
      suucha_riichi: 0,
      suukaikan: 0,
      sanchahou: 0,
    },
    rejected: 0,
  };
}

/** Thrown when a game cannot be driven any further — always a bug, never a rule. */
export class HarnessError extends Error {}

/**
 * A table of four agents, driven to the end of a game.
 *
 * The loop is deliberately shaped like `Table.drain()` will be: gather the seats that owe a
 * decision, prompt each with exactly its legal options, wait, then apply the answers in seat order,
 * dropping any that the earlier ones have made stale. That last part is not a nicety — it is how a
 * call window resolves when a pon and a pass arrive for the same discard.
 */
export class BotTable {
  private readonly state: GameState;
  private readonly roster: SeatRoster;
  private readonly players: PlayerInfo[];
  private readonly answers = new Map<Seat, SeatAnswer>();
  private readonly stats = emptyStats();
  private readonly events: GameEvent[] = [];
  private readonly metrics: InMemoryBotMetrics;
  private readonly deliverEvents: boolean;
  private readonly timers: Timers;
  private readonly answerTimeoutMs: number;
  private readonly maxHands: number;
  private readonly maxActionsPerHand: number;
  private readonly onHandEnd: ((record: HandRecord) => void) | undefined;

  private seq = 0;
  private promptCounter = 0;
  private outstanding: { seats: Set<Seat>; resolve: () => void } | null = null;
  private handActions: AppliedAction[] = [];

  constructor(private readonly options: BotTableOptions) {
    const config = options.config ?? STANDARD_RULES;
    const levels = options.levels ?? (['normal', 'normal', 'normal', 'normal'] as const);
    const registry = options.registry ?? createDefaultRegistry();
    const metrics = options.metrics ?? new InMemoryBotMetrics();

    this.state = createGameState(options.seed, config);
    this.metrics = metrics;
    this.deliverEvents = options.deliverEvents ?? true;
    this.timers = options.timers ?? INSTANT_TIMERS;
    this.answerTimeoutMs = options.answerTimeoutMs ?? 10_000;
    this.maxHands = options.maxHands ?? 40;
    this.maxActionsPerHand = options.maxActionsPerHand ?? 1_000;
    this.onHandEnd = options.onHandEnd;

    const profiles = SEATS.map((seat) => profileForLevel(levels[seat] ?? 'normal'));
    this.players = SEATS.map((seat) => botPlayerInfoFor(profiles[seat]!, seat));

    const submit: AnswerSink = (answer) => {
      this.receive(answer);
    };

    const agents = SEATS.map((seat) => {
      const custom = options.agentFor?.(seat, { submit, metrics, timers: this.timers });
      if (custom != null) return custom;

      const profile = profiles[seat]!;
      const policy = registry.create(options.policyKey ?? profile.policy, {
        level: profile.level,
        params: profile.params,
        // A stream per seat, derived from the game seed: reproducible, and seat 0's choices do not
        // shift seat 3's the way a shared stream would.
        rng: prng(`${options.seed}:bot:${String(seat)}`),
      });
      return new BotSeat(seat, policy, {
        submit,
        rng: prng(`${options.seed}:pace:${String(seat)}`),
        pacing: options.pacing ?? INSTANT_PACING,
        timers: this.timers,
        metrics,
      });
    }) as unknown as [SeatAgent, SeatAgent, SeatAgent, SeatAgent];

    this.roster = new SeatRoster(agents);
  }

  /** Play until the game ends. Resolves with the summary; throws on any harness-level failure. */
  async playGame(): Promise<GameSummary> {
    this.emit([
      {
        t: 'game-start',
        config: this.state.config,
        players: this.players,
        seedHash: seedHash(this.options.seed),
        seed: this.options.seed,
      },
    ]);
    this.emit(startHand(this.state));

    for (let hand = 0; hand < this.maxHands; hand++) {
      await this.playHand();
      if (this.state.gameOver) {
        this.roster.dispose();
        return {
          seed: this.options.seed,
          placements: finalPlacements(this.state),
          scores: [...this.state.scores],
          stats: this.stats,
          metrics: this.metrics,
          events: this.events,
        };
      }
      this.emit(startHand(this.state));
    }
    throw new HarnessError(`Game did not finish within ${String(this.maxHands)} hands`);
  }

  private async playHand(): Promise<void> {
    const handIndex = this.state.handIndex;
    const scoresBefore = [...this.state.scores];
    const round = this.state.round;
    const kyoku = this.state.kyoku;
    const honba = this.state.honba;
    const dealer = this.state.dealerSeat;
    const riichiSticks = this.state.riichiSticks;
    const from = this.events.length;
    this.handActions = [];

    for (let step = 0; step < this.maxActionsPerHand; step++) {
      if (this.state.phase === 'hand-end' || this.state.phase === 'game-end') {
        this.stats.hands++;
        this.recordHandEnd({
          handIndex,
          round,
          kyoku,
          honba,
          dealer,
          riichiSticks,
          from,
          scoresBefore,
        });
        return;
      }

      if (this.state.phase === 'awaiting-draw') {
        // A draw is server-initiated (`docs/03-domain-model.md` §5) — no seat is asked.
        this.apply(this.state.turn, { type: 'draw' });
        continue;
      }

      const seats = SEATS.filter((seat) => legalActions(this.state, seat).length > 0);
      if (seats.length === 0) {
        throw new HarnessError(`Nobody can act in phase ${this.state.phase}`);
      }
      await this.promptAndApply(seats);
    }
    throw new HarnessError(
      `Hand ${String(handIndex)} exceeded ${String(this.maxActionsPerHand)} actions`,
    );
  }

  private async promptAndApply(seats: readonly Seat[]): Promise<void> {
    const prompts = new Map<Seat, Prompt>();
    for (const seat of seats) {
      const options = promptOptions(legalActions(this.state, seat));
      if (options.length === 0) throw new HarnessError(`Seat ${String(seat)} has no wire options`);
      prompts.set(seat, {
        promptId: `${String(this.state.handIndex)}:${String(this.promptCounter++)}:${String(seat)}`,
        seat,
        options,
        deadline: Date.now() + this.answerTimeoutMs,
        bankRemaining: 0,
      });
    }

    this.answers.clear();
    const answered = this.awaitAnswers(new Set(prompts.keys()));
    for (const [seat, prompt] of prompts) {
      this.roster.get(seat).onPrompt(prompt, this.viewFor(seat, prompt));
    }
    await answered;

    for (const seat of seats) {
      const prompt = prompts.get(seat)!;
      const answer = this.answers.get(seat);
      if (answer === undefined || answer.promptId !== prompt.promptId) continue;

      // An earlier seat's answer may have closed the window; the real table rejects those as
      // `STALE_PROMPT`, and here they simply have nothing left to apply.
      const legal = legalActions(this.state, seat);
      if (legal.length === 0) continue;

      const resolved = resolveEngineAction(this.state, seat, answer.action, legal);
      if (resolved === null) {
        this.stats.rejected++;
        this.metrics.fallback('harness', 'illegal');
        this.apply(
          seat,
          resolveEngineAction(this.state, seat, safeFallback(prompt.options), legal) ?? {
            type: 'pass',
          },
        );
        continue;
      }
      this.apply(seat, resolved);
    }
  }

  /** Resolves once every prompted seat has answered. A seat that never answers fails the game. */
  private awaitAnswers(seats: Set<Seat>): Promise<void> {
    if (seats.size === 0) return Promise.resolve();
    const settled = new Promise<void>((resolve) => {
      this.outstanding = { seats, resolve };
    });
    if (this.answerTimeoutMs <= 0) return settled;

    const guard = REAL_TIMERS.delay(this.answerTimeoutMs);
    return Promise.race([
      settled.then(() => {
        guard.cancel();
      }),
      guard.promise.then(() => {
        throw new HarnessError(
          `Seats ${[...seats].join(', ')} did not answer within ${String(this.answerTimeoutMs)} ms`,
        );
      }),
    ]);
  }

  private receive(answer: SeatAnswer): void {
    this.answers.set(answer.seat, answer);
    const outstanding = this.outstanding;
    if (outstanding === null) return;
    outstanding.seats.delete(answer.seat);
    if (outstanding.seats.size === 0) {
      this.outstanding = null;
      outstanding.resolve();
    }
  }

  private viewFor(seat: Seat, prompt: Prompt | null): PlayerView {
    return buildPlayerView(this.state, seat, {
      tableId: 'harness',
      seq: this.seq,
      players: this.players,
      prompt,
    });
  }

  private apply(seat: Seat, action: EngineAction): void {
    this.stats.actions++;
    this.countAction(action);
    this.handActions.push({ seat, action });
    this.emit(applyAction(this.state, seat, action));
  }

  private countAction(action: EngineAction): void {
    switch (action.type) {
      case 'chi':
      case 'pon':
        this.stats.calls++;
        break;
      case 'ankan':
      case 'shouminkan':
      case 'daiminkan':
        this.stats.calls++;
        this.stats.kans++;
        break;
      case 'discard':
        if (action.riichi === true) this.stats.riichi++;
        break;
      default:
        break;
    }
  }

  private emit(events: readonly GameEvent[]): void {
    for (const event of events) {
      this.seq++;
      this.events.push(event);
      this.tally(event);
      if (!this.deliverEvents) continue;
      for (const seat of SEATS) {
        this.roster.get(seat).onEvent(project(event, seat), this.viewFor(seat, null));
      }
    }
  }

  private tally(event: GameEvent): void {
    if (event.t === 'agari') {
      this.stats.agari++;
      if (event.winners.length > 1) this.stats.doubleRon++;
      for (const winner of event.winners) {
        if (winner.seat === winner.from) this.stats.tsumo++;
        else this.stats.ron++;
        if (winner.yakuman.length > 0) this.stats.yakuman++;
        if (winner.yaku.some((yaku) => yaku.name === 'chankan')) this.stats.chankan++;
      }
    } else if (event.t === 'ryuukyoku') {
      this.stats.ryuukyoku[event.reason]++;
      if (event.nagashi !== undefined) this.stats.nagashi += event.nagashi.length;
    }
  }

  private recordHandEnd(context: {
    handIndex: number;
    round: number;
    kyoku: number;
    honba: number;
    dealer: Seat;
    riichiSticks: number;
    from: number;
    scoresBefore: number[];
  }): void {
    const outcome = this.state.outcome;
    if (outcome === null) throw new HarnessError('Hand ended with no outcome');
    this.tallyOpenTenpai(outcome);
    this.onHandEnd?.({
      handIndex: context.handIndex,
      round: context.round,
      kyoku: context.kyoku,
      honba: context.honba,
      dealer: context.dealer,
      riichiSticks: context.riichiSticks,
      events: this.events.slice(context.from),
      actions: this.handActions,
      outcome,
      scoresBefore: context.scoresBefore,
      state: this.state,
    });
  }

  /**
   * Count open hands that reached tenpai but could not have won.
   *
   * `docs/10-bots.md` §3's hardest rule is "never call in a way that leaves the hand yakuless", and
   * a yakuless open tenpai is what breaking it looks like from outside: the engine will not offer
   * such a hand a ron, so it plays to the draw having spent its concealment for nothing. It is a
   * *statistic* rather than an assertion because a hand can legitimately drift into one after a
   * call that was sound when it was made — but it should stay rare, and the harness test says so.
   */
  private tallyOpenTenpai(outcome: HandOutcome): void {
    if (outcome.kind !== 'ryuukyoku' || outcome.reason !== 'exhaustive') return;
    for (const seat of SEATS) {
      const hand = this.state.hands[seat];
      if (!outcome.tenpai[seat]) continue;
      if (hand.melds.every((meld) => meld.type === 'ankan')) continue;
      this.stats.openTenpai++;
      if (!canEverWin(this.state, seat)) this.stats.openYakulessTenpai++;
    }
  }
}

/** Whether any of a seat's waits would score — the honest test for "this hand has a yaku". */
function canEverWin(state: GameState, seat: Seat): boolean {
  const hand = state.hands[seat];
  for (const kind of handWaits(hand)) {
    for (let copy = 0; copy < 4; copy++) {
      const tile = kind * 4 + copy;
      if (hand.concealed.includes(tile)) continue;
      if (evaluateWin(state, seat, tile, false) !== null) return true;
    }
  }
  return false;
}

/** Play one game and return its summary. */
export async function playHanchan(options: BotTableOptions): Promise<GameSummary> {
  return new BotTable(options).playGame();
}
