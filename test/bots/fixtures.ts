/**
 * Rare-situation fixtures: what the soak is really for.
 *
 * Spec: `tasks/backlog.md` M2 → "Soak script + rare-situation fixture collector" and "Fixtures
 * committed for: yakuman, double/triple ron, suukaikan, nagashi mangan, chankan, kyuushu";
 * `docs/10-bots.md` §6 — *"These situations are almost impossible to reach by hand-writing tests,
 * and they are exactly where scoring bugs hide."*
 *
 * A fixture is **not** a recording of what the bots did. It is a hand: the seed, the game-scoped
 * state it started from, and the exact action sequence, plus the outcome the engine produced. That
 * makes it a regression test of the *engine* that survives every future change to the policy —
 * `baseline_v2` will play these hands differently, and the fixtures will still assert the same
 * scoring.
 *
 * They are found rather than written. A triple ron happens about once in fifty thousand hands; the
 * only realistic way to have one in the suite is to let four bots play until they find one.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { GameEvent, Seat } from '@contracts/actions.js';

import { applyAction, createGameState, startHand } from '@engine/index.js';
import type { EngineAction, GameState, HandOutcome } from '@engine/index.js';

import type { HandRecord } from './harness.js';

export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/**
 * The situations worth keeping. Each is a scoring or state-machine path that ordinary play almost
 * never reaches, and each one has cost some implementation somewhere a wrong payment.
 */
export const SITUATIONS = [
  'yakuman',
  'double_ron',
  'triple_ron',
  'suukaikan',
  'nagashi_mangan',
  'chankan',
  'kyuushu_kyuuhai',
  'suufon_renda',
  'suucha_riichi',
  'rinshan_kaihou',
  'haitei_houtei',
  'kan_dora',
] as const;

export type Situation = (typeof SITUATIONS)[number];

export interface FixtureExpectation {
  kind: 'agari' | 'ryuukyoku';
  reason?: string;
  scoreDeltas: number[];
  tenpai?: boolean[];
  nagashi?: Seat[];
  winners?: {
    seat: Seat;
    from: Seat;
    han: number;
    fu: number;
    points: number;
    yaku: string[];
    yakuman: string[];
    limitName: string | null;
  }[];
}

export interface RareFixture {
  situation: Situation;
  /** Why this hand was kept — free text, for whoever opens the file in three years. */
  note: string;
  seed: string;
  handIndex: number;
  start: {
    round: number;
    kyoku: number;
    honba: number;
    dealer: Seat;
    riichiSticks: number;
    scores: number[];
  };
  actions: { seat: Seat; action: EngineAction }[];
  expect: FixtureExpectation;
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * The part of a hand these functions read.
 *
 * Both a live `HandRecord` and a replayed fixture satisfy it, which is what lets the regression
 * test ask the *same* questions of a replay that the soak asked of the original.
 */
export interface HandDigest {
  events: readonly GameEvent[];
  outcome: HandOutcome;
}

function agariOf(events: readonly GameEvent[]): Extract<GameEvent, { t: 'agari' }> | undefined {
  return events.find((event): event is Extract<GameEvent, { t: 'agari' }> => event.t === 'agari');
}

function ryuukyokuOf(
  events: readonly GameEvent[],
): Extract<GameEvent, { t: 'ryuukyoku' }> | undefined {
  return events.find(
    (event): event is Extract<GameEvent, { t: 'ryuukyoku' }> => event.t === 'ryuukyoku',
  );
}

/** Which of the interesting situations this hand contains. A hand can be several at once. */
export function situationsIn(record: HandDigest): { situation: Situation; note: string }[] {
  const found: { situation: Situation; note: string }[] = [];
  const agari = agariOf(record.events);
  const ryuukyoku = ryuukyokuOf(record.events);

  if (agari !== undefined) {
    for (const winner of agari.winners) {
      if (winner.yakuman.length > 0) {
        found.push({ situation: 'yakuman', note: `yakuman: ${winner.yakuman.join('+')}` });
      }
      const names = winner.yaku.map((yaku) => yaku.name);
      if (names.includes('chankan')) {
        found.push({ situation: 'chankan', note: 'a shouminkan robbed' });
      }
      if (names.includes('rinshan_kaihou')) {
        found.push({ situation: 'rinshan_kaihou', note: 'won on the replacement tile' });
      }
      if (names.includes('haitei_raoyue') || names.includes('houtei_raoyui')) {
        found.push({ situation: 'haitei_houtei', note: 'won on the last tile of the wall' });
      }
    }
    if (agari.winners.length === 2) {
      found.push({ situation: 'double_ron', note: 'two seats ronned the same discard' });
    }
    if (record.events.some((event) => event.t === 'dora-revealed')) {
      found.push({ situation: 'kan_dora', note: 'a kan dora was revealed before the win' });
    }
  }

  if (ryuukyoku !== undefined) {
    if (ryuukyoku.reason === 'sanchahou') {
      found.push({ situation: 'triple_ron', note: 'three ron declarations abort the hand' });
    }
    if (ryuukyoku.reason === 'suukaikan') {
      found.push({ situation: 'suukaikan', note: 'four kans across more than one seat' });
    }
    if (ryuukyoku.reason === 'kyuushu_kyuuhai') {
      found.push({ situation: 'kyuushu_kyuuhai', note: 'nine terminals and honours on the deal' });
    }
    if (ryuukyoku.reason === 'suufon_renda') {
      found.push({ situation: 'suufon_renda', note: 'four identical wind discards' });
    }
    if (ryuukyoku.reason === 'suucha_riichi') {
      found.push({ situation: 'suucha_riichi', note: 'all four seats declared riichi' });
    }
    if (ryuukyoku.nagashi !== undefined && ryuukyoku.nagashi.length > 0) {
      found.push({ situation: 'nagashi_mangan', note: 'every discard a terminal, none called' });
    }
  }

  return found;
}

export function expectationOf(record: HandDigest): FixtureExpectation {
  const outcome: HandOutcome = record.outcome;
  if (outcome.kind === 'agari') {
    const agari = agariOf(record.events);
    return {
      kind: 'agari',
      scoreDeltas: [...outcome.scoreDeltas],
      winners: (agari?.winners ?? []).map((winner) => ({
        seat: winner.seat,
        from: winner.from,
        han: winner.han,
        fu: winner.fu,
        points: winner.points,
        yaku: winner.yaku.map((yaku) => yaku.name),
        yakuman: [...winner.yakuman],
        limitName: winner.limitName,
      })),
    };
  }
  return {
    kind: 'ryuukyoku',
    reason: outcome.reason,
    scoreDeltas: [...outcome.scoreDeltas],
    tenpai: [...outcome.tenpai],
    ...(outcome.nagashi.length > 0 ? { nagashi: [...outcome.nagashi] } : {}),
  };
}

/** Turn a hand the soak found interesting into fixtures — one per situation it contains. */
export function collectFixtures(seed: string, record: HandRecord): RareFixture[] {
  const situations = situationsIn(record);
  if (situations.length === 0) return [];

  const base = {
    seed,
    handIndex: record.handIndex,
    start: {
      round: record.round,
      kyoku: record.kyoku,
      honba: record.honba,
      dealer: record.dealer,
      riichiSticks: record.riichiSticks,
      scores: [...record.scoresBefore],
    },
    actions: record.actions.map((applied) => ({ seat: applied.seat, action: applied.action })),
    expect: expectationOf(record),
  };

  return situations.map(({ situation, note }) => ({ situation, note, ...base }));
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

/**
 * Rebuild the hand from the fixture and run it.
 *
 * The wall comes back from `seed` and `handIndex` — the same two numbers the game used — so
 * nothing about the tiles has to be stored. If the shuffle ever changes, every fixture fails
 * loudly, which is the correct outcome: published seeds would stop verifying too.
 */
export function replayFixture(fixture: RareFixture): { state: GameState; events: GameEvent[] } {
  const state = createGameState(fixture.seed);
  state.handIndex = fixture.handIndex;
  state.round = fixture.start.round as GameState['round'];
  state.kyoku = fixture.start.kyoku;
  state.honba = fixture.start.honba;
  state.dealerSeat = fixture.start.dealer;
  state.riichiSticks = fixture.start.riichiSticks;
  state.scores = [...fixture.start.scores] as GameState['scores'];

  const events: GameEvent[] = [...startHand(state)];
  for (const { seat, action } of fixture.actions) {
    events.push(...applyAction(state, seat, action));
  }
  return { state, events };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function fixturePath(situation: Situation): string {
  return join(FIXTURE_DIR, `${situation}.json`);
}

/**
 * Pretty JSON, except that each action stays on one line.
 *
 * A hand is two hundred actions; fully expanded that is a two-thousand-line file whose diff is
 * unreadable and whose only real content is a list. One line per action keeps the file skimmable —
 * `{"seat":2,"action":{"type":"pon","tiles":[…]}}` is a sentence — and cuts it to a fifth.
 */
export function serialiseFixture(fixture: RareFixture): string {
  const actions = fixture.actions.map((action) => `    ${JSON.stringify(action)}`).join(',\n');
  const withPlaceholder = { ...fixture, actions: '@@ACTIONS@@' };
  return `${JSON.stringify(withPlaceholder, null, 2).replace(
    '"@@ACTIONS@@"',
    `[\n${actions}\n  ]`,
  )}\n`;
}

/**
 * Write one file per situation, skipping any that already exists.
 *
 * Skipping rather than overwriting is deliberate: a committed fixture is a regression test, and a
 * later soak finding a *different* triple ron is not a reason to throw away the one the suite has
 * been guarding with. Delete the file to re-collect.
 */
export function writeFixtures(fixtures: readonly RareFixture[]): RareFixture[] {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const written: RareFixture[] = [];
  const existing = new Set(loadFixtures().map((fixture) => fixture.situation));
  for (const fixture of fixtures) {
    if (existing.has(fixture.situation)) continue;
    writeFileSync(fixturePath(fixture.situation), serialiseFixture(fixture), 'utf8');
    written.push(fixture);
  }
  return written;
}

export function loadFixtures(): RareFixture[] {
  let names: string[];
  try {
    names = readdirSync(FIXTURE_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .sort()
    .map((name) => JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8')) as RareFixture);
}
