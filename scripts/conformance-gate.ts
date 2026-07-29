/**
 * The M1 conformance gate: 10 000 real Tenhou hands, zero divergence.
 *
 * Spec: `docs/04-game-engine.md` §5; `tasks/backlog.md` M1 → conformance.
 *
 *   npm run corpus:fetch     download the corpus (once; it is cached and gitignored)
 *   npm run corpus:gate      replay it and enforce the gate
 *   npm run corpus:gate -- --hands 500     lower the bar for a quick local check
 *
 * Deliberately *not* a vitest case. The gate replays twelve thousand hands and its useful output
 * is a grouped report of distinct divergences, each with a game id and hand number to open — that
 * is a CI step with a log, not an assertion. The PR-sized half lives in
 * `test/corpus/conformance.test.ts` and runs the committed sample on every push.
 *
 * Exit code 1 on any divergence, on any hand the harness could not set up, or on too few hands.
 */

import { corpusFiles, loadGame, CACHE_DIR } from '../test/corpus/load.js';
import { emptyReport, replayGame, summarise } from '../test/corpus/replay.js';

/** `tasks/backlog.md` M1: **Gate: 10 000 hands, zero divergence**. */
const REQUIRED_HANDS = 10_000;

function intArg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = Number.parseInt(process.argv[index + 1] ?? '', 10);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} needs a positive integer`);
  return value;
}

const required = intArg('hands', REQUIRED_HANDS);
const files = corpusFiles('full');

if (files.length === 0) {
  console.error(`No logs in ${CACHE_DIR}. Run \`npm run corpus:fetch\` first.`);
  process.exit(1);
}

const started = Date.now();
const report = emptyReport();
for (const file of files) {
  try {
    replayGame(loadGame(file), report);
  } catch (error) {
    // A log the parser cannot read at all. Counted, never swallowed.
    report.divergences.push({
      gameId: file,
      hand: -1,
      kyoku: -1,
      kind: 'harness',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}
const seconds = ((Date.now() - started) / 1000).toFixed(1);

console.log(
  `Replayed ${String(report.hands)} hands from ${String(report.games)} games in ${seconds}s`,
);

let failed = false;

if (report.skipped.size > 0) {
  console.error('\nHands the harness could not replay:');
  for (const [reason, count] of report.skipped) console.error(`  ${String(count)}× ${reason}`);
  failed = true;
}

if (report.divergences.length > 0) {
  console.error(`\n${String(report.divergences.length)} divergences:\n`);
  for (const line of summarise(report)) console.error(line);
  failed = true;
}

if (report.hands < required) {
  console.error(
    `\nGate needs ${String(required)} hands, corpus has ${String(report.hands)}. ` +
      `Run \`npm run corpus:fetch\` to top it up — tenhou keeps a rolling window of logs, so a ` +
      `cold cache may need filling over more than one day.`,
  );
  failed = true;
}

if (failed) process.exit(1);
console.log(`\nGate green: ${String(report.hands)} hands, zero divergence.`);
