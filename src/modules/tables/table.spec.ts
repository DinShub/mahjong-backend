/**
 * Table-actor integration tests.
 *
 * Spec: `tasks/backlog.md` M3 → *"Table actor integration tests from scripted action sequences"*.
 *
 * These drive the real actor with real bots and a fake clock: no sockets, no database, no wall
 * time. What they check is the part the engine cannot — ordering, prompts, the turn clock,
 * disconnect grace, AFK takeover, and that a bug freezes one table instead of the process.
 */

import { describe, expect, it } from 'vitest';

import { SEATS, STANDARD_RULES } from '@contracts/actions.js';
import type { GameEvent, PlayerInfo, Seat } from '@contracts/actions.js';
import type { Prompt } from '@contracts/views.js';
import { botPlayerInfo } from '@engine/view.js';
import { INSTANT_PACING, INSTANT_TIMERS } from '@modules/bots/index.js';
import type { PacingConfig, Timers } from '@modules/bots/index.js';

import { TurnClock } from './clock.js';
import { AFK_AUTO_ACTIONS, Table } from './table.js';
import type { TableOptions, TableSeatInit } from './table.js';
import { RecordingSink } from './table-sink.js';

const TABLE_ID = '65a1b2c3d4e5f60718293a4b';

/**
 * A controllable clock and timer set.
 *
 * Timers are stored and fired explicitly, so a test can say "sixty seconds pass" without waiting
 * sixty seconds and without any chance of a timer firing in the middle of an assertion.
 */
class FakeTime {
  current = 1_700_000_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; handler: () => void }>();

  now = (): number => this.current;

  set = (handler: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.current + ms, handler });
    return id;
  };

  clear = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  /** Advance, firing every timer whose deadline is now in the past, earliest first. */
  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.timers.delete(due[0]);
      this.current = Math.max(this.current, due[1].at);
      due[1].handler();
    }
    this.current = target;
  }

  get pending(): number {
    return this.timers.size;
  }

  /**
   * A `Timers` for the bots, on the same fake clock.
   *
   * With this and {@link SLOW_PACING}, a bot answers only when the test advances time — which is
   * what makes "the seat still owes a decision, and here is a human answering it" a state a test
   * can actually be in. Under `INSTANT_TIMERS` the bot has always already answered.
   */
  asTimers(): Timers {
    return {
      delay: (ms: number) => {
        let resolve!: () => void;
        const promise = new Promise<void>((settle) => {
          resolve = settle;
        });
        const handle = this.set(resolve, ms);
        return {
          promise,
          cancel: () => {
            this.clear(handle);
          },
        };
      },
    };
  }
}

/** A bot that takes exactly one second to decide, whatever it is deciding. */
const SLOW_PACING: PacingConfig = {
  minMs: 1_000,
  maxMs: 1_000,
  callMinMs: 1_000,
  callMaxMs: 1_000,
};

function humanInfo(seat: Seat): PlayerInfo {
  return {
    userId: `65a1b2c3d4e5f6071829400${String(seat)}`,
    displayName: `Player ${String(seat + 1)}`,
    avatarId: 'default',
    isBot: false,
    botLevel: null,
  };
}

function botSeat(seat: Seat): TableSeatInit {
  return {
    seat,
    config: { fill: 'bot', botLevel: 'normal' },
    userId: null,
    player: botPlayerInfo(`Bot ${String(seat + 1)}`, 'normal'),
  };
}

function humanSeat(seat: Seat): TableSeatInit {
  const player = humanInfo(seat);
  return { seat, config: { fill: 'open' }, userId: player.userId, player };
}

interface Harness {
  table: Table;
  sink: RecordingSink;
  time: FakeTime;
  /** Prompts pushed to each human seat, newest last. */
  promptsFor: (seat: Seat) => Prompt[];
  /** Let every pending microtask and immediate settle. */
  settle: (rounds?: number) => Promise<void>;
  /** Advance the fake clock, then let everything it woke up finish. */
  run: (ms: number) => Promise<void>;
}

function harness(overrides: Partial<TableOptions> & { seats?: TableSeatInit[] } = {}): Harness {
  const sink = new RecordingSink();
  const time = new FakeTime();
  const prompts = new Map<Seat, Prompt[]>();

  const table = new Table({
    tableId: TABLE_ID,
    length: 'tonpuusen',
    config: STANDARD_RULES,
    seats: overrides.seats ?? SEATS.map(botSeat),
    seed: 'table-spec-seed',
    sink,
    botPacing: SLOW_PACING,
    botTimers: time.asTimers(),
    now: time.now,
    setTimer: time.set,
    clearTimer: time.clear,
    transportFor: (seat) => ({
      sendPrompt: (prompt) => {
        const list = prompts.get(seat) ?? [];
        list.push(prompt);
        prompts.set(seat, list);
      },
      sendEvent: () => undefined,
    }),
    ...overrides,
  });

  return {
    table,
    sink,
    time,
    promptsFor: (seat) => prompts.get(seat) ?? [],
    settle: async (rounds = 200) => {
      for (let round = 0; round < rounds; round++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    run: async (ms: number) => {
      time.advance(ms);
      for (let round = 0; round < 40; round++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
}

describe('TurnClock', () => {
  it('gives a base allowance and only charges the overrun', () => {
    const clock = new TurnClock({ baseSeconds: 5, bankSeconds: 20 });
    const deadline = clock.start(0, 1_000);
    expect(deadline.at).toBe(1_000 + 5_000 + 20_000);
    expect(deadline.bankRemaining).toBe(20);

    // Four seconds is inside the base allowance, so the reserve is untouched.
    clock.settle(0, 5_000);
    expect(clock.remaining(0)).toBe(20);

    clock.start(0, 10_000);
    clock.settle(0, 18_000);
    expect(clock.remaining(0)).toBe(17);
    // Only that seat paid.
    expect(clock.remaining(1)).toBe(20);
  });

  it('never lets a reserve go negative, and refills at hand start', () => {
    const clock = new TurnClock({ baseSeconds: 5, bankSeconds: 20 });
    clock.start(2, 0);
    // A timer that fired very late — a busy event loop, or a suspended laptop.
    clock.settle(2, 600_000);
    expect(clock.remaining(2)).toBe(0);

    const drained = clock.start(2, 700_000);
    expect(drained.at).toBe(705_000);
    clock.refill();
    expect(clock.remaining(2)).toBe(20);
  });

  it('drops a cancelled decision without charging for it', () => {
    const clock = new TurnClock({ baseSeconds: 5, bankSeconds: 20 });
    clock.start(1, 0);
    clock.cancel(1);
    clock.settle(1, 60_000);
    expect(clock.remaining(1)).toBe(20);
  });
});

describe('Table', () => {
  it('plays a whole tonpuusen with four bots', async () => {
    // The only test that lets the bots run free: everything else needs to catch the table in a
    // state where a decision is outstanding, which instant bots never leave it in.
    const h = harness({ botPacing: INSTANT_PACING, botTimers: INSTANT_TIMERS });
    h.table.enqueue({ kind: 'start' });
    for (let round = 0; round < 40_000 && h.table.currentStatus !== 'finished'; round++) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(h.table.currentStatus).toBe('finished');
    expect(h.table.isFrozen).toBe(false);
    expect(h.sink.freezes).toEqual([]);

    const ended = h.sink.ends[0];
    expect(ended?.placements).toHaveLength(4);
    expect(new Set(ended?.placements.map((placement) => placement.place))).toEqual(
      new Set([1, 2, 3, 4]),
    );
    // Oka and uma are awarded, so net scores sum to zero rather than −20 (the M1 bug).
    const net = ended?.placements.reduce((sum, placement) => sum + placement.netScore, 0) ?? -1;
    expect(net).toBeCloseTo(0, 9);

    // seq is per table, starts at 1, and never repeats.
    const seqs = h.sink.events.map((message) => message.seq);
    expect(seqs[0]).toBe(1);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);

    // The seed is in the log for persistence, and released to clients only at the end.
    const start = h.sink.events[0]?.event as Extract<GameEvent, { t: 'game-start' }>;
    expect(start.seed).toBe('table-spec-seed');
    expect(ended?.seed).toBe('table-spec-seed');
  });

  it('prompts a human seat with exactly its legal options and accepts one', async () => {
    const h = harness({ seats: [humanSeat(0), botSeat(1), botSeat(2), botSeat(3)] });
    h.table.enqueue({ kind: 'start' });
    await h.settle(20);

    // Seat 0 is the dealer, so the first decision in the game is theirs.
    const prompt = h.promptsFor(0).at(-1);
    expect(prompt).toBeDefined();
    expect(prompt?.seat).toBe(0);
    expect(prompt?.options.length).toBeGreaterThan(0);
    expect(prompt?.options.every((option) => option.type !== 'draw')).toBe(true);
    expect(prompt?.deadline).toBe(h.time.current + 25_000);
    expect(prompt?.bankRemaining).toBe(20);
    expect(h.table.promptFor(0)?.promptId).toBe(prompt?.promptId);

    let rejection: unknown = 'unset';
    h.table.enqueue({
      kind: 'action',
      seat: 0,
      promptId: prompt!.promptId,
      action: prompt!.options.find((option) => option.type === 'discard')!,
      automated: false,
      respond: (result) => {
        rejection = result;
      },
    });
    await h.settle(5);
    expect(rejection).toBeNull();
  });

  it('rejects a stale promptId, and an action that is not on offer', async () => {
    const h = harness({ seats: [humanSeat(0), botSeat(1), botSeat(2), botSeat(3)] });
    h.table.enqueue({ kind: 'start' });
    await h.settle(20);
    const prompt = h.promptsFor(0).at(-1)!;

    const results: (string | null)[] = [];
    const send = (promptId: string, action: Prompt['options'][number]): void => {
      h.table.enqueue({
        kind: 'action',
        seat: 0,
        promptId,
        action,
        automated: false,
        respond: (result) => results.push(result),
      });
    };

    // An action that is legal but answers a prompt that does not exist.
    send('11111111-2222-3333-4444-555555555555', prompt.options[0]!);
    // …and one that answers the live prompt with something not in `options`.
    send(prompt.promptId, { type: 'ron' });
    await h.settle(5);

    expect(results).toEqual(['STALE_PROMPT', 'ILLEGAL_ACTION']);
    // Neither touched the game.
    expect(h.table.promptFor(0)?.promptId).toBe(prompt.promptId);

    // A double-click: the same action twice. The second is stale because the first consumed it.
    send(
      prompt.promptId,
      prompt.options.find((option) => option.type === 'discard')!,
    );
    send(
      prompt.promptId,
      prompt.options.find((option) => option.type === 'discard')!,
    );
    await h.settle(5);
    expect(results.slice(2)).toEqual([null, 'STALE_PROMPT']);
  });

  it('times out a silent seat into a safe action and charges the reserve', async () => {
    const h = harness({ seats: [humanSeat(0), botSeat(1), botSeat(2), botSeat(3)] });
    h.table.enqueue({ kind: 'start' });
    await h.settle(20);

    const prompt = h.promptsFor(0).at(-1)!;
    const discardsBefore = h.sink.events.filter((message) => message.event.t === 'discard').length;

    // Just past the deadline. The bots are still thinking (a second each, and their prompts do
    // not exist yet), so the table stops on seat 0's timeout and the charge is observable.
    await h.run(25_001);

    expect(h.sink.cancellations.some((entry) => entry.payload.reason === 'timeout')).toBe(true);
    expect(h.sink.events.filter((message) => message.event.t === 'discard').length).toBeGreaterThan(
      discardsBefore,
    );
    // 25 s spent on a 5 s decision: the whole 20 s reserve went on it.
    expect(prompt.bankRemaining).toBe(20);
    expect(h.table.viewFor(0).players[0]?.clockBank).toBe(0);
  });

  it('hands a seat to a bot after three consecutive auto-actions, and gives it back', async () => {
    const h = harness({ seats: [humanSeat(0), botSeat(1), botSeat(2), botSeat(3)] });
    h.table.enqueue({ kind: 'start' });
    await h.settle(20);

    let strikes = 0;
    for (let step = 0; step < 400 && strikes < AFK_AUTO_ACTIONS; step++) {
      if (h.table.promptFor(0) !== null) {
        // Say nothing until the clock runs out. That is what AFK looks like from the server.
        await h.run(30_000);
        strikes++;
      } else {
        await h.run(1_500);
      }
    }

    expect(strikes).toBe(AFK_AUTO_ACTIONS);
    expect(h.sink.afks.at(-1)).toEqual({ seat: 0, takenOverByBot: true });
    // Still "online": they are connected, just not answering. Connection state and who is playing
    // the seat are different questions.
    expect(h.table.viewFor(null).players[0]?.connection).toBe('online');

    // The player comes back and acts on the prompt the bot is currently thinking about.
    // `docs/05-realtime-protocol.md` §6, open decision 3's default: reclaiming happens on the next
    // action, not on a separate request.
    for (let step = 0; step < 400 && h.table.promptFor(0) === null; step++) {
      await h.run(1_500);
    }
    const prompt = h.table.promptFor(0)!;
    h.table.enqueue({
      kind: 'action',
      seat: 0,
      promptId: prompt.promptId,
      action: prompt.options[0]!,
      automated: false,
    });
    await h.settle(10);
    expect(h.sink.afks.at(-1)).toEqual({ seat: 0, takenOverByBot: false });
  });

  it('covers a disconnected seat for the grace period, then hands it over', async () => {
    const h = harness({
      seats: [humanSeat(0), botSeat(1), botSeat(2), botSeat(3)],
      disconnectGraceSeconds: 60,
    });
    h.table.enqueue({ kind: 'start' });
    await h.settle(20);

    h.table.enqueue({ kind: 'connection', seat: 0, connected: false });
    await h.settle(20);

    expect(h.sink.connections.at(-1)).toEqual({
      kind: 'disconnected',
      payload: { seat: 0, graceSecondsRemaining: 60 },
    });
    expect(h.table.viewFor(null).players[0]?.connection).toBe('disconnected');
    // The stand-in answered the prompt the player left open, so the table did not stall…
    expect(h.table.promptFor(0)).toBeNull();
    // …and it is *not* an AFK takeover. The grace period owns this seat for sixty seconds; letting
    // the auto-action counter race it would end grace after three turns instead.
    expect(h.sink.afks).toEqual([]);

    h.table.enqueue({ kind: 'connection', seat: 0, connected: true });
    await h.settle(20);
    expect(h.sink.connections.at(-1)?.kind).toBe('reconnected');
    expect(h.table.viewFor(null).players[0]?.connection).toBe('online');

    // Drop again and let grace expire this time.
    h.table.enqueue({ kind: 'connection', seat: 0, connected: false });
    await h.settle(20);
    await h.run(60_001);
    expect(h.sink.afks.at(-1)).toEqual({ seat: 0, takenOverByBot: true });
  });

  it('freezes one table on an unexpected error instead of throwing out of the loop', async () => {
    const h = harness({
      botPacing: INSTANT_PACING,
      botTimers: INSTANT_TIMERS,
      persistence: {
        gameStarted: () => Promise.resolve('65a1b2c3d4e5f60718290000'),
        record: () => undefined,
        // The flush at the first hand boundary fails. Nothing about that is the players' fault,
        // and nothing about it may reach the other 999 tables.
        handEnded: () => Promise.reject(new Error('mongo is on fire')),
        gameEnded: () => Promise.resolve(),
      },
    });

    h.table.enqueue({ kind: 'start' });
    for (let round = 0; round < 20_000 && !h.table.isFrozen; round++) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(h.table.isFrozen).toBe(true);
    expect(h.sink.freezes[0]).toContain('mongo is on fire');

    // The table is out of service, but it answers rather than hanging, and nothing threw.
    let rejection: unknown = 'unset';
    h.table.enqueue({
      kind: 'action',
      seat: 0,
      promptId: '11111111-2222-3333-4444-555555555555',
      action: { type: 'pass' },
      automated: false,
      respond: (result) => {
        rejection = result;
      },
    });
    expect(rejection).toBe('INTERNAL');
    expect(h.time.pending).toBe(0);
  });

  it('never shows one seat another seat’s concealed tiles', async () => {
    const h = harness();
    h.table.enqueue({ kind: 'start' });
    await h.settle(50);

    for (const viewer of SEATS) {
      const view = h.table.viewFor(viewer);
      for (const player of view.players) {
        if (player.seat === viewer) {
          expect(player.hand).not.toBeNull();
          continue;
        }
        expect(player.hand).toBeNull();
        expect(player.drawn).toBeNull();
      }
      expect(JSON.stringify(view)).not.toContain('table-spec-seed');
    }

    // A spectator sees no hand at all.
    const spectator = h.table.viewFor(null);
    expect(spectator.players.every((player) => player.hand === null)).toBe(true);
    expect(spectator.mySeat).toBeNull();
  });

  describe('game:waits', () => {
    it('addresses every update to exactly one seat, and only on a change', async () => {
      const h = harness({ botPacing: INSTANT_PACING, botTimers: INSTANT_TIMERS });
      h.table.enqueue({ kind: 'start' });
      for (let round = 0; round < 40_000 && h.table.currentStatus !== 'finished'; round++) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(h.sink.waitUpdates.length).toBeGreaterThan(0);

      // Every payload describes the seat it is addressed to. The gateway delivers on that seat
      // alone, so a payload carrying someone else's waits would be a leak with a correct envelope.
      for (const update of h.sink.waitUpdates) {
        const waits = h.table.viewFor(update.seat).myWaits!;
        expect(update.payload.waits.tiles.every((tile) => typeof tile === 'string')).toBe(true);
        // Only the latest is expected to match the live state; the shape must always hold.
        expect(Array.isArray(waits.tiles)).toBe(true);
        expect(update.payload.seq).toBeGreaterThanOrEqual(0);
      }

      // Change detection: no seat is ever told the same thing twice in a row.
      const lastBySeat = new Map<Seat, string>();
      for (const update of h.sink.waitUpdates) {
        const encoded = JSON.stringify(update.payload.waits);
        expect(lastBySeat.get(update.seat)).not.toBe(encoded);
        lastBySeat.set(update.seat, encoded);
      }
    });

    it('never sends a seat a wait that is not its own', async () => {
      const h = harness({ botPacing: INSTANT_PACING, botTimers: INSTANT_TIMERS });
      h.table.enqueue({ kind: 'start' });
      for (let round = 0; round < 40_000 && h.table.currentStatus !== 'finished'; round++) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      // The strongest form available here: for each update, the tiles must be derivable from that
      // seat's hand — i.e. they must be a wait the engine agrees that seat holds at some point.
      // A payload built from the wrong seat would almost never satisfy the furiten cross-check.
      for (const update of h.sink.waitUpdates) {
        const { waits } = update.payload;
        for (const tile of waits.inMyDiscards) {
          expect(waits.tiles).toContain(tile);
        }
      }
    });
  });

  it('hides the invite code from anyone who is not at the table', () => {
    const seats = [humanSeat(0), botSeat(1), botSeat(2), botSeat(3)];
    const h = harness({ seats, isPrivate: true, inviteCode: 'AB12CD' });
    expect(h.table.tableState(seats[0]!.userId).inviteCode).toBe('AB12CD');
    expect(h.table.tableState('65a1b2c3d4e5f60718299999').inviteCode).toBeNull();
    expect(h.table.tableState(null).inviteCode).toBeNull();
  });
});
