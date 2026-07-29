import { describe, expect, it, vi } from 'vitest';

import type { Action, GameEvent, Seat } from '@contracts/actions.js';
import type { PlayerView, Prompt } from '@contracts/views.js';

import { InMemoryBotMetrics } from './metrics.js';
import { INSTANT_PACING } from './pacing.js';
import type { BotInput, BotPolicy } from './policy.js';
import {
  BotSeat,
  HumanSeat,
  INSTANT_TIMERS,
  REAL_TIMERS,
  SeatRoster,
  isOffered,
  safeFallback,
} from './seat-agent.js';
import type { SeatAgent, SeatAnswer, Timers } from './seat-agent.js';
import { ZERO_RNG } from './testkit.js';

const VIEW = { mySeat: 0 } as unknown as PlayerView;
const EVENT: GameEvent = { t: 'hand-end', nextDealer: 1, nextHonba: 0, riichiSticks: 0 };

function promptWith(options: Action[], promptId = 'p1', seat: Seat = 0): Prompt {
  return { promptId, seat, options, deadline: 0, bankRemaining: 0 };
}

function policyReturning(answer: Action | (() => Promise<Action>)): BotPolicy {
  return {
    key: 'test',
    level: 'normal',
    decide: (): Action | Promise<Action> => (typeof answer === 'function' ? answer() : answer),
  };
}

function seatWith(
  policy: BotPolicy,
  overrides: Partial<ConstructorParameters<typeof BotSeat>[2]> = {},
): { seat: BotSeat; answers: SeatAnswer[]; metrics: InMemoryBotMetrics } {
  const answers: SeatAnswer[] = [];
  const metrics = new InMemoryBotMetrics();
  const seat = new BotSeat(0, policy, {
    submit: (answer) => answers.push(answer),
    rng: ZERO_RNG,
    pacing: INSTANT_PACING,
    timers: INSTANT_TIMERS,
    metrics,
    ...overrides,
  });
  return { seat, answers, metrics };
}

describe('HumanSeat', () => {
  it('forwards prompts and events to its transport and closes on dispose', () => {
    const transport = {
      sendPrompt: vi.fn(),
      sendEvent: vi.fn(),
      close: vi.fn(),
    };
    const agent = new HumanSeat(2, transport);
    const prompt = promptWith([{ type: 'pass' }], 'p', 2);

    agent.onPrompt(prompt, VIEW);
    agent.onEvent(EVENT, VIEW);
    agent.dispose();

    expect(agent.kind).toBe('human');
    expect(transport.sendPrompt).toHaveBeenCalledWith(prompt, VIEW);
    expect(transport.sendEvent).toHaveBeenCalledWith(EVENT, VIEW);
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it('survives a transport with no close hook', () => {
    const agent = new HumanSeat(0, { sendPrompt: vi.fn(), sendEvent: vi.fn() });
    expect(() => {
      agent.dispose();
    }).not.toThrow();
  });
});

describe('BotSeat', () => {
  it('submits the policy’s answer against the prompt it was asked', async () => {
    const { seat, answers, metrics } = seatWith(policyReturning({ type: 'pass' }));
    seat.onPrompt(promptWith([{ type: 'pass' }, { type: 'ron' }]), VIEW);
    await seat.whenIdle();

    expect(answers).toEqual([{ seat: 0, promptId: 'p1', action: { type: 'pass' } }]);
    expect(metrics.decisions).toBe(1);
    expect(metrics.fallbackCount).toBe(0);
  });

  it('falls back and records a metric when the policy throws', async () => {
    const { seat, answers, metrics } = seatWith({
      key: 'boom',
      level: 'normal',
      decide: () => {
        throw new Error('policy bug');
      },
    });
    seat.onPrompt(promptWith([{ type: 'pass' }, { type: 'ron' }]), VIEW);
    await seat.whenIdle();

    expect(answers[0]!.action).toEqual({ type: 'pass' });
    expect(metrics.fallbacks.get('error')).toBe(1);
  });

  it('falls back when the policy answers with something that was not offered', async () => {
    const { seat, answers, metrics } = seatWith(policyReturning({ type: 'tsumo' }));
    seat.onPrompt(promptWith([{ type: 'discard', tile: '1m' }]), VIEW);
    await seat.whenIdle();

    // Not `pass` — a turn prompt has no pass, so the table's tsumogiri stand-in answers for it.
    expect(answers[0]!.action).toEqual({ type: 'auto-discard' });
    expect(metrics.fallbacks.get('illegal')).toBe(1);
  });

  it('falls back when the policy exceeds its budget', async () => {
    let release: (action: Action) => void = () => undefined;
    const { seat, answers, metrics } = seatWith(
      policyReturning(
        () =>
          new Promise<Action>((resolve) => {
            release = resolve;
          }),
      ),
      { timers: REAL_TIMERS, decisionBudgetMs: 5 },
    );

    seat.onPrompt(promptWith([{ type: 'pass' }]), VIEW);
    await seat.whenIdle();
    release({ type: 'ron' });

    expect(answers[0]!.action).toEqual({ type: 'pass' });
    expect(metrics.fallbacks.get('timeout')).toBe(1);
  });

  it('drops an answer to a prompt that has been superseded', async () => {
    const gate: { resolve: (action: Action) => void }[] = [];
    const policy: BotPolicy = {
      key: 'slow',
      level: 'normal',
      decide: (_input: BotInput) =>
        new Promise<Action>((resolve) => {
          gate.push({ resolve });
        }),
    };
    const { seat, answers } = seatWith(policy);

    seat.onPrompt(promptWith([{ type: 'pass' }], 'first'), VIEW);
    seat.onPrompt(promptWith([{ type: 'pass' }], 'second'), VIEW);
    gate[0]!.resolve({ type: 'pass' });
    gate[1]!.resolve({ type: 'pass' });
    await seat.whenIdle();

    // The first decision is abandoned: answering a stale prompt is how a double-click desyncs a
    // table, and the seat must not do it even when its own policy was simply slow.
    expect(answers).toHaveLength(1);
    expect(answers[0]!.promptId).toBe('second');
  });

  it('answers nothing once disposed', async () => {
    const { seat, answers } = seatWith(policyReturning({ type: 'pass' }));
    seat.dispose();
    seat.onPrompt(promptWith([{ type: 'pass' }]), VIEW);
    await seat.whenIdle();
    expect(answers).toEqual([]);
  });

  it('ignores a prompt with no options and swallows events', async () => {
    const { seat, answers } = seatWith(policyReturning({ type: 'pass' }));
    seat.onPrompt(promptWith([]), VIEW);
    seat.onEvent();
    await seat.whenIdle();
    expect(answers).toEqual([]);
  });

  it('waits out its pacing delay before answering', async () => {
    const waits: number[] = [];
    const timers: Timers = {
      delay(ms) {
        waits.push(ms);
        return { promise: Promise.resolve(), cancel: () => undefined };
      },
    };
    const { seat } = seatWith(policyReturning({ type: 'pass' }), {
      timers,
      pacing: { minMs: 400, maxMs: 400, callMinMs: 700, callMaxMs: 700 },
    });

    seat.onPrompt(promptWith([{ type: 'discard', tile: '1m' }]), VIEW);
    await seat.whenIdle();
    expect(waits[0]).toBe(400);
  });

  it('never lets a rejection escape an un-awaited decision', async () => {
    // The table calls `onPrompt` and walks away. A promise that rejects with nobody holding it
    // takes the process down, so the seat has to be the one that catches.
    const seen: string[] = [];
    const { seat, metrics } = seatWith(policyReturning({ type: 'pass' }), {
      submit: () => {
        throw new Error('the table exploded');
      },
      onFallback: (detail) => seen.push(detail.reason),
    });

    seat.onPrompt(promptWith([{ type: 'pass' }]), VIEW);
    await expect(seat.whenIdle()).resolves.toBeUndefined();
    expect(seen).toEqual(['seat-crash']);
    expect(metrics.fallbacks.get('error')).toBe(1);
  });

  it('reports a fallback to its caller as well as its metrics', async () => {
    const seen: string[] = [];
    const { seat } = seatWith(policyReturning({ type: 'tsumo' }), {
      onFallback: (detail) => seen.push(detail.reason),
    });
    seat.onPrompt(promptWith([{ type: 'pass' }]), VIEW);
    await seat.whenIdle();
    expect(seen).toEqual(['illegal']);
  });
});

describe('safeFallback', () => {
  it('passes when passing is allowed', () => {
    expect(safeFallback([{ type: 'ron' }, { type: 'pass' }])).toEqual({ type: 'pass' });
  });

  it('auto-discards on a turn prompt', () => {
    expect(safeFallback([{ type: 'discard', tile: '3p' }, { type: 'tsumo' }])).toEqual({
      type: 'auto-discard',
    });
  });

  it('takes the first option when a prompt offers neither', () => {
    expect(safeFallback([{ type: 'kyuushu' }])).toEqual({ type: 'kyuushu' });
    expect(safeFallback([])).toEqual({ type: 'pass' });
  });
});

describe('isOffered', () => {
  it('compares actions the way the table does', () => {
    const options: Action[] = [
      { type: 'discard', tile: '5m' },
      { type: 'pon', tiles: ['1z', '1z'] },
    ];
    expect(isOffered({ type: 'discard', tile: '5m' }, options)).toBe(true);
    expect(isOffered({ type: 'discard', tile: '5m', riichi: true }, options)).toBe(false);
    expect(isOffered({ type: 'pon', tiles: ['1z', '1z'] }, options)).toBe(true);
    expect(isOffered({ type: 'chi', tiles: ['1z', '1z'] }, options)).toBe(false);
  });
});

describe('SeatRoster', () => {
  function stub(seat: Seat): SeatAgent & { prompts: Prompt[]; disposed: boolean } {
    const agent = {
      seat,
      kind: 'bot' as const,
      prompts: [] as Prompt[],
      disposed: false,
      onPrompt(prompt: Prompt): void {
        agent.prompts.push(prompt);
      },
      onEvent(): void {
        /* no-op */
      },
      dispose(): void {
        agent.disposed = true;
      },
    };
    return agent;
  }

  it('rejects agents that disagree about their seat', () => {
    const agents = [stub(0), stub(1), stub(3), stub(3)] as const;
    expect(() => new SeatRoster([...agents])).toThrow(RangeError);
  });

  it('swaps an occupant and disposes the outgoing agent', () => {
    const original = stub(2);
    const roster = new SeatRoster([stub(0), stub(1), original, stub(3)]);
    const replacement = stub(2);

    expect(roster.replaceAgent(2, replacement)).toBe(original);
    expect(original.disposed).toBe(true);
    expect(roster.get(2)).toBe(replacement);
    expect(roster.all()).toHaveLength(4);
  });

  it('re-asks the outstanding prompt so a takeover answers it', () => {
    const roster = new SeatRoster([stub(0), stub(1), stub(2), stub(3)]);
    const replacement = stub(1);
    const prompt = promptWith([{ type: 'pass' }], 'open', 1);

    roster.replaceAgent(1, replacement, { prompt, view: VIEW });
    expect(replacement.prompts).toEqual([prompt]);
  });

  it('refuses a replacement for the wrong seat', () => {
    const roster = new SeatRoster([stub(0), stub(1), stub(2), stub(3)]);
    expect(() => roster.replaceAgent(1, stub(2))).toThrow(RangeError);
  });

  it('disposes every agent', () => {
    const agents = [stub(0), stub(1), stub(2), stub(3)] as const;
    new SeatRoster([agents[0], agents[1], agents[2], agents[3]]).dispose();
    expect(agents.every((agent) => agent.disposed)).toBe(true);
  });
});
