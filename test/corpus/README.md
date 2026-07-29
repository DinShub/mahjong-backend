# Conformance corpus

Replays real [Tenhou](https://tenhou.net) games through the engine and requires it to reach the same
answer on every hand. Spec: [`docs/04-game-engine.md` §5](../../../docs/04-game-engine.md);
milestone: `tasks/backlog.md` M1.

Everything here is **dev-only**. Nothing under `src/` imports it and none of it ships.

## Running it

```bash
npm test                     # includes the committed sample — 24 games, no network
npm run corpus:fetch         # download ~12 000 hands into cache/ (gitignored, ~20 min, once)
npm run corpus:gate          # the M1 gate: 10 000 hands, zero divergence
npm run corpus:fetch -- --stats           # what is cached
npm run corpus:fetch -- --sample 24       # regenerate sample/ from cache/
```

## Why this test is worth more than the unit tests

Every other test in `src/engine/` checks the engine against what `docs/01-ruleset.md` _says_. This
one checks it against what a few thousand real games _did_. Where the two disagree, the games win.

Bringing the gate to zero took nine engine fixes, and four corrections to the ruleset doc — because
where the doc was wrong, the unit tests were wrong in exactly the same way, having been written from
it. The rest were optimisations that held for every hand anyone had thought to write a fixture for:

| What the corpus found                                                           | Where            |
| ------------------------------------------------------------------------------- | ---------------- |
| A double-wind pair is 4 fu, not 2 — the doc said Tenhou paid 2, and it does not | `score/yaku.ts`  |
| Honba increments on _every_ draw, including one the dealer was noten for        | `apply.ts`       |
| Ippatsu survives an ankan (it must not — any call cancels it)                   | `apply.ts`       |
| A player holding a completed hand could not declare riichi instead of winning   | `legal.ts`       |
| Temporary furiten never lifted for a player who called rather than drew         | `apply.ts`       |
| A second kan before the discard lost the first kan's dora indicator             | `apply.ts`       |
| Two readings tying on payout kept the first, not the higher fu                  | `score/score.ts` |
| Tenhou has no daiminkan-rinshan liability; the doc invented one                 | `apply.ts`       |
| Oka was subtracted from everyone and awarded to nobody                          | `apply.ts`       |

## How a hand is replayed

1. **Rebuild the wall.** A log fixes every physical tile — who was dealt what, the draw order, the
   rinshan tiles, the dora and ura indicators. Laid back into the engine's 136-slot wall layout,
   the engine deals the same hands and draws the same tiles, so any difference in outcome is a
   difference in _rules_ rather than in luck. `dealHands()` keeps the traditional 4-4-4-1 order
   precisely so this is possible.
2. **Drive `applyAction`.** Every draw, discard, call, riichi and win becomes an engine action, and
   `applyAction` re-validates each one against `legalActions()`. A call Tenhou allowed and the
   engine forbids throws, and is reported as loudly as a wrong score.
3. **Diff.** Yaku list, han, fu, points, per-seat score deltas, and which dora indicators were face
   up. Between hands, the engine's own dealer rotation, honba, sticks and running scores are checked
   against the next hand's `<INIT>`; at the end, `finalPlacements()` against Tenhou's `owari`.

## Files

|                       |                                                                            |
| --------------------- | -------------------------------------------------------------------------- |
| `mjlog.ts`            | The `.mjlog` parser — gzipped XML, with Tenhou's packed meld bitfield      |
| `source.ts`           | Which games are replayable, decoded from the `gm-XXXX` bits in the game id |
| `yaku-table.ts`       | Tenhou yaku ids ↔ the engine's `YakuId`s                                   |
| `replay.ts`           | Wall reconstruction, the action driver, and the comparison                 |
| `load.ts`             | Finding logs on disk                                                       |
| `conformance.test.ts` | The PR-sized run over `sample/`                                            |
| `sample/`             | 24 committed games, picked for feature coverage rather than recency        |
| `cache/`              | The downloaded corpus. Gitignored — reproduce it with `corpus:fetch`       |

## Two deliberate non-comparisons

Both are documented ruleset choices, not engine behaviour, so the harness works around them rather
than reporting them every hand:

- **Uma.** Tenhou pays `+20 / +10 / −10 / −20`; this project pays `+15 / +5 / −5 / −15`
  (`docs/01-ruleset.md` §4). The replay recomputes the net score from the engine's _placement_ under
  Tenhou's table, so the placement order, the seat-order tie-break, the leftover riichi sticks and
  the oka are all still checked — only the two constants are allowed to differ.
- **Discard copies.** `legalActions()` offers one representative per equivalent choice: three
  ordinary 5m in hand are one option, not three. A log names a specific copy, so the driver matches
  on `(kind, red, tedashi-or-tsumogiri)` instead of on the tile id.

## About tenhou.net

The fetch script downloads public game records from a free service. It keeps two requests in flight
with a delay, stops the moment it has enough hands, and skips anything already on disk, so a
re-run costs nothing. The cache is deliberately gitignored rather than vendored: it is reproducible,
and there is no reason to keep a copy of someone else's data in this repository.
