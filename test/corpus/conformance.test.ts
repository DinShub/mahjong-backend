/**
 * Conformance replay over the committed sample.
 *
 * Spec: `docs/04-game-engine.md` §5; `tasks/backlog.md` M1 → conformance.
 *
 * This is the PR-sized half of the conformance gate. It replays `test/corpus/sample/` — two dozen
 * real Tenhou games, chosen so that between them they exercise every call type, riichi, ippatsu,
 * chankan, rinshan, haitei/houtei, kan dora, ura dora, double ron, a yakuman, three abortive draw
 * types and a game end. It needs no network and runs in about a second.
 *
 * The **gate** is the other half: `npm run corpus:gate` replays the full downloaded corpus and
 * requires 10 000 hands at zero divergence. That is the milestone's acceptance criterion; this
 * file is what stops a regression reaching it.
 *
 * Point `CORPUS=full` at this file to run it against the whole cache instead.
 */

import { describe, expect, it } from 'vitest';

import { corpusDir, corpusFiles, loadGame, selectedCorpus } from './load.js';
import { emptyReport, replayGame, summarise } from './replay.js';

const corpus = selectedCorpus();
const files = corpusFiles(corpus);

describe(`conformance replay (${corpus})`, () => {
  it('has logs to replay', () => {
    // The sample is committed, so an empty list means the checkout is broken rather than that
    // someone forgot to download something.
    expect(files.length, `no logs in ${corpusDir(corpus)}`).toBeGreaterThan(0);
  });

  const report = emptyReport();
  for (const file of files) replayGame(loadGame(file), report);

  it('parses and replays every hand', () => {
    expect(report.games).toBe(files.length);
    expect(report.hands).toBeGreaterThan(0);
    // A hand the harness cannot set up is a hole in the gate, not a pass.
    expect([...report.skipped]).toEqual([]);
  });

  it('agrees with Tenhou on every hand', () => {
    // The message is the point of this assertion: on a failure it prints the distinct divergences
    // with a worked example of each, which is what a fix starts from.
    expect(report.divergences.length, `\n${summarise(report).join('\n')}\n`).toBe(0);
  });

  it('covers the call types, riichi and the draw reasons the sample was picked for', () => {
    // Guards the sample itself. It is easy to regenerate it against a thin slice of the cache and
    // end up gating on nothing but ordinary hands; these are the paths it exists to exercise.
    const games = files.map((file) => loadGame(file));
    const events = games.flatMap((game) => game.hands.flatMap((hand) => hand.events));

    const calls = new Set(events.filter((event) => event.t === 'call').map((event) => event.type));
    expect([...calls].sort()).toEqual(['ankan', 'chi', 'daiminkan', 'pon', 'shouminkan']);

    expect(events.some((event) => event.t === 'reach')).toBe(true);
    expect(events.some((event) => event.t === 'dora')).toBe(true);

    const draws = new Set(
      events.filter((event) => event.t === 'ryuukyoku').map((event) => event.reason),
    );
    expect(draws.has('exhaustive')).toBe(true);
    expect(draws.size).toBeGreaterThan(1);

    const agari = events.filter((event) => event.t === 'agari');
    expect(agari.some((event) => event.yakuman.length > 0)).toBe(true);
    expect(agari.some((event) => event.uraIndicators.length > 0)).toBe(true);
    // Chankan, rinshan, haitei and houtei — the four situational yaku that depend on the engine
    // tracking *when* a tile arrived rather than what it was.
    for (const id of [3, 4, 5, 6]) {
      expect(
        agari.some((event) => event.yaku.some((entry) => entry.id === id)),
        `no hand in the sample scores Tenhou yaku ${String(id)}`,
      ).toBe(true);
    }
  });
});
