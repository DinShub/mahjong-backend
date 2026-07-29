/**
 * The M2 soak: bots play until something breaks, and collect what they find.
 *
 * Spec: `tasks/milestones.md` M2 — *"Soak run: 100 000 bot hanchans overnight; collect rare-situation
 * fixtures"*; `docs/10-bots.md` §6.
 *
 *   npm run bots:soak                            1 000 hanchans, the default local run
 *   npm run bots:soak -- --games 100000          the overnight run
 *   npm run bots:soak -- --collect               also write rare-situation fixtures
 *   npm run bots:soak -- --seed nightly          change the seed prefix
 *   npm run bots:soak -- --levels easy,hard,normal,hard    mix difficulties
 *   npm run bots:soak -- --only soak-417         replay one game
 *
 * It is single-process on purpose — the work is embarrassingly parallel, so N shells with
 * different `--seed` prefixes is all the parallelism it needs and none of the complexity.
 *
 * Deliberately not a vitest case, for the same reason as the conformance gate: its useful output is
 * a report and a set of reproducing seeds, and it runs for hours. `test/bots/harness.test.ts` is
 * the PR-sized version.
 *
 * Every failure prints the seed that reproduces it. That is the entire point of threading a seeded
 * PRNG through the bots as well as the wall — a soak failure you cannot replay is a rumour.
 */

import type { BotLevel } from '@contracts/actions.js';

import { collectFixtures, writeFixtures } from '../test/bots/fixtures.js';
import type { RareFixture } from '../test/bots/fixtures.js';
import { playHanchan } from '../test/bots/harness.js';
import type { GameStats } from '../test/bots/harness.js';

interface Failure {
  seed: string;
  error: string;
}

function intArg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = Number.parseInt(process.argv[index + 1] ?? '', 10);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} needs a positive integer`);
  return value;
}

function stringArg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? fallback : (process.argv[index + 1] ?? fallback);
}

const only = stringArg('only', '');
const games = only === '' ? intArg('games', 1_000) : 1;
const prefix = stringArg('seed', 'soak');
const collecting = process.argv.includes('--collect');
const quiet = process.argv.includes('--quiet');

const LEVELS: readonly BotLevel[] = ['easy', 'normal', 'hard'];
const levels = stringArg('levels', 'normal,normal,normal,normal')
  .split(',')
  .map((name) => {
    const level = name.trim() as BotLevel;
    if (!LEVELS.includes(level)) throw new Error(`--levels: '${name}' is not a bot level`);
    return level;
  });
if (levels.length !== 4) throw new Error('--levels needs four comma-separated levels');

const totals: GameStats = {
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

function accumulate(stats: GameStats): void {
  totals.hands += stats.hands;
  totals.actions += stats.actions;
  totals.agari += stats.agari;
  totals.tsumo += stats.tsumo;
  totals.ron += stats.ron;
  totals.doubleRon += stats.doubleRon;
  totals.riichi += stats.riichi;
  totals.calls += stats.calls;
  totals.kans += stats.kans;
  totals.chankan += stats.chankan;
  totals.yakuman += stats.yakuman;
  totals.nagashi += stats.nagashi;
  totals.openTenpai += stats.openTenpai;
  totals.openYakulessTenpai += stats.openYakulessTenpai;
  totals.rejected += stats.rejected;
  for (const reason of Object.keys(totals.ryuukyoku) as (keyof GameStats['ryuukyoku'])[]) {
    totals.ryuukyoku[reason] += stats.ryuukyoku[reason];
  }
}

const failures: Failure[] = [];
const fixtures = new Map<string, RareFixture>();
const started = Date.now();
let fallbacks = 0;
let decisionMs = 0;
let decisions = 0;

for (let index = 0; index < games; index++) {
  const seed = only === '' ? `${prefix}-${String(index)}` : only;
  try {
    const summary = await playHanchan({
      seed,
      levels,
      // The baseline policy is stateless, so pushing four projected views per event is pure cost.
      // The seam itself is exercised by `test/bots/harness.test.ts`, which leaves it on.
      deliverEvents: false,
      onHandEnd: collecting
        ? (record) => {
            for (const fixture of collectFixtures(seed, record)) {
              if (!fixtures.has(fixture.situation)) fixtures.set(fixture.situation, fixture);
            }
          }
        : undefined,
    });
    accumulate(summary.stats);
    fallbacks += summary.metrics.fallbackCount;
    decisionMs += summary.metrics.totalMs;
    decisions += summary.metrics.decisions;
    if (summary.stats.rejected > 0) {
      failures.push({ seed, error: `${String(summary.stats.rejected)} rejected bot answers` });
    }
  } catch (error) {
    failures.push({
      seed,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }

  if (!quiet && index > 0 && index % 250 === 0) {
    const rate = (index / ((Date.now() - started) / 1000)).toFixed(1);
    console.log(
      `  ${String(index)}/${String(games)} games (${rate}/s, ${String(failures.length)} failures)`,
    );
  }
}

const seconds = (Date.now() - started) / 1000;
const pct = (part: number, whole: number): string =>
  whole === 0 ? '—' : `${((100 * part) / whole).toFixed(1)}%`;
const per = (part: number, whole: number): string =>
  whole === 0 ? '—' : (part / whole).toFixed(2);

console.log(`
${String(games)} hanchans, ${String(totals.hands)} hands in ${seconds.toFixed(1)}s (${(games / seconds).toFixed(1)} games/s)
  actions          ${String(totals.actions)}
  agari            ${String(totals.agari)} (${pct(totals.agari, totals.hands)} of hands) — ${String(totals.tsumo)} tsumo, ${String(totals.ron)} ron
  double ron       ${String(totals.doubleRon)}
  riichi           ${String(totals.riichi)} (${per(totals.riichi, totals.hands)} per hand, ${pct(totals.riichi, 4 * totals.hands)} of seats)
  calls            ${String(totals.calls)}, of which kans ${String(totals.kans)}
  yakuman          ${String(totals.yakuman)}
  chankan          ${String(totals.chankan)}
  nagashi          ${String(totals.nagashi)}
  open tenpai      ${String(totals.openTenpai)}, yakuless ${String(totals.openYakulessTenpai)} (${pct(totals.openYakulessTenpai, totals.openTenpai)})
  draws            ${Object.entries(totals.ryuukyoku)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason} ${String(count)}`)
    .join(', ')}
  bot decisions    ${String(decisions)}, mean ${(decisions === 0 ? 0 : decisionMs / decisions).toFixed(2)} ms, fallbacks ${String(fallbacks)}`);

if (collecting) {
  const written = writeFixtures([...fixtures.values()]);
  console.log(`\nFixtures: ${written.length} situations → test/bots/fixtures/`);
  for (const fixture of written)
    console.log(`  ${fixture.situation}  ${fixture.seed} hand ${String(fixture.handIndex)}`);
}

if (fallbacks > 0) {
  console.error(`\n${String(fallbacks)} bot decisions fell back to a table-generated action.`);
}

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} failing games:\n`);
  const seen = new Set<string>();
  for (const failure of failures) {
    const head = failure.error.split('\n')[0] ?? failure.error;
    if (seen.has(head)) continue;
    seen.add(head);
    console.error(`  seed ${failure.seed}\n${failure.error}\n`);
  }
  console.error(`Reproduce with: npm run bots:soak -- --only ${failures[0]!.seed}`);
  process.exit(1);
}

if (fallbacks > 0) process.exit(1);
console.log('\nSoak green.');
