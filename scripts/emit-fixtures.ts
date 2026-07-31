/**
 * Publish the rare-situation fixtures in **wire** form, for the frontend.
 *
 *   npm run emit:fixtures            write dist-fixtures/
 *   npm run emit:fixtures -- --check fail if dist-fixtures/ is stale (CI)
 *
 * `docs/07-frontend.md` §9: *"The mock socket server replays canned `GameEvent[]` fixtures — the
 * same fixtures the backend engine tests produce, so FE and BE are tested against literally the
 * same data."* This is the "same data" part. `test/bots/fixtures/*.json` are **engine** fixtures:
 * `TileId`s and an action list, replayed through the real state machine. A client cannot read
 * them — it has never heard of a `TileId` — so this script replays each one and records what a
 * client at that table would actually have received:
 *
 * - `snapshot`  — the `PlayerView` at the start of the hand, i.e. the join path.
 * - `steps`     — the projected `GameEvent`s in order, with the prompts `mySeat` was offered
 *                 interleaved at the points it had to decide, and the answer it gave.
 * - `final`     — the `PlayerView` after the last action, so the client's own event fold can be
 *                 checked against the server's state rather than against a hand-written literal.
 *
 * That last one is the point of the whole file. The frontend folds events into a view in order to
 * render; this gives that fold a reference produced by the engine that is already held to a
 * 12 009-hand conformance gate.
 *
 * Emitted files are projected for exactly one seat. Everything a client is not allowed to see is
 * already gone by the time it is written — the same `project()` and `buildPlayerView()` the
 * gateway uses — so nothing here can leak concealed tiles into a repository that has no way to
 * know it should not have them.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SEATS } from '@contracts/actions.js';
import type { Action, GameEvent, Seat } from '@contracts/actions.js';
import { project } from '@contracts/project.js';
import type { PlayerView } from '@contracts/views.js';

import {
  applyAction,
  buildPlayerView,
  createGameState,
  legalActions,
  promptOptions,
  startHand,
  toWireAction,
} from '@engine/index.js';
import type { GameState } from '@engine/index.js';

import { TEST_PLAYERS } from '../src/modules/bots/testkit.js';
import { loadFixtures } from '../test/bots/fixtures.js';
import type { RareFixture } from '../test/bots/fixtures.js';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-fixtures');

interface EventStep {
  t: 'event';
  seq: number;
  event: GameEvent;
}

interface PromptStep {
  t: 'prompt';
  /** Exactly what the server would have put in `Prompt.options`. */
  options: Action[];
  /** What the seat actually did, and what the replay applies whatever the client answers. */
  answer: Action;
}

type Step = EventStep | PromptStep;

interface WireFixture {
  situation: string;
  note: string;
  seed: string;
  handIndex: number;
  mySeat: Seat;
  snapshot: PlayerView;
  steps: Step[];
  final: PlayerView;
}

const TABLE_ID = 'fixture-table';

function viewAt(state: GameState, seat: Seat, seq: number): PlayerView {
  return buildPlayerView(state, seat, {
    tableId: TABLE_ID,
    seq,
    players: TEST_PLAYERS,
  });
}

/**
 * The seat with the most decisions to make.
 *
 * A fixture projected for a seat that only ever draws and discards exercises nothing; picking the
 * busiest seat is what puts calls, kans and wins in front of the client under test. Ties go to the
 * lowest seat so the choice is stable across runs.
 */
function busiestSeat(fixture: RareFixture): Seat {
  const counts = new Map<Seat, number>(SEATS.map((seat) => [seat, 0]));
  for (const { seat, action } of fixture.actions) {
    if (action.type === 'draw') continue;
    counts.set(seat, (counts.get(seat) ?? 0) + 1);
  }
  let best: Seat = 0;
  for (const seat of SEATS) if ((counts.get(seat) ?? 0) > (counts.get(best) ?? 0)) best = seat;
  return best;
}

function buildWireFixture(fixture: RareFixture): WireFixture {
  const mySeat = busiestSeat(fixture);

  const state = createGameState(fixture.seed);
  state.handIndex = fixture.handIndex;
  state.round = fixture.start.round as GameState['round'];
  state.kyoku = fixture.start.kyoku;
  state.honba = fixture.start.honba;
  state.dealerSeat = fixture.start.dealer;
  state.riichiSticks = fixture.start.riichiSticks;
  state.scores = [...fixture.start.scores] as GameState['scores'];

  // `hand-start` is consumed by building the snapshot rather than replayed: a client that joins a
  // table mid-game is sent a view, not the history, and that is the path worth pinning.
  startHand(state);
  const snapshot = viewAt(state, mySeat, 1);

  const steps: Step[] = [];
  let seq = 1;

  for (const { seat, action } of fixture.actions) {
    if (seat === mySeat && action.type !== 'draw') {
      steps.push({
        t: 'prompt',
        options: promptOptions(legalActions(state, seat)),
        answer: toWireAction(action),
      });
    }
    for (const event of applyAction(state, seat, action)) {
      seq += 1;
      steps.push({ t: 'event', seq, event: project(event, mySeat) });
    }
  }

  return {
    situation: fixture.situation,
    note: fixture.note,
    seed: fixture.seed,
    handIndex: fixture.handIndex,
    mySeat,
    snapshot,
    steps,
    final: viewAt(state, mySeat, seq),
  };
}

function serialise(fixture: WireFixture): string {
  // Steps one per line: a hand is a couple of hundred of them and a fully expanded diff is
  // unreadable, exactly as `test/bots/fixtures.ts` found for the engine form.
  const steps = fixture.steps.map((step) => `    ${JSON.stringify(step)}`).join(',\n');
  const shell = { ...fixture, steps: '@@STEPS@@' };
  return `${JSON.stringify(shell, null, 2).replace('"@@STEPS@@"', `[\n${steps}\n  ]`)}\n`;
}

function manifestOf(files: Map<string, string>): string {
  const hashes: Record<string, string> = {};
  for (const [name, contents] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    hashes[name] = createHash('sha256').update(contents).digest('hex');
  }
  return `${JSON.stringify({ generator: 'emit:fixtures', files: hashes }, null, 2)}\n`;
}

function main(): void {
  const check = process.argv.includes('--check');
  const fixtures = loadFixtures();
  if (fixtures.length === 0) {
    console.error('no engine fixtures found; run `npm run bots:soak` first');
    process.exit(1);
  }

  const files = new Map<string, string>();
  for (const fixture of fixtures) {
    files.set(`${fixture.situation}.json`, serialise(buildWireFixture(fixture)));
  }
  files.set('manifest.json', manifestOf(files));

  if (check) {
    const stale: string[] = [];
    for (const [name, contents] of files) {
      const path = join(OUT_DIR, name);
      if (!existsSync(path) || readFileSync(path, 'utf8') !== contents) stale.push(name);
    }
    const extra = existsSync(OUT_DIR)
      ? readdirSync(OUT_DIR).filter((name) => !files.has(name))
      : [];
    if (stale.length > 0 || extra.length > 0) {
      console.error(
        `dist-fixtures is stale: ${[...stale, ...extra.map((n) => `${n} (extra)`)].join(', ')}`,
      );
      console.error('run `npm run emit:fixtures` and commit the result');
      process.exit(1);
    }
    console.log(`dist-fixtures is up to date (${String(files.size - 1)} fixtures)`);
    return;
  }

  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });
  for (const [name, contents] of files) writeFileSync(join(OUT_DIR, name), contents, 'utf8');
  console.log(`wrote ${String(files.size - 1)} wire fixtures to dist-fixtures/`);
}

main();
