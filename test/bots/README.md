# Bot harness and soak

Four `SeatAgent`s play whole games with every engine assertion on, and the rare hands they stumble
into become regression fixtures. Spec: [`docs/10-bots.md`](../../../docs/10-bots.md) §6; milestone:
`tasks/backlog.md` M2.

Everything here is **dev-only**. Nothing under `src/` imports it and none of it ships. The policies
themselves live in [`src/modules/bots/`](../../src/modules/bots) and do ship.

## Running it

```bash
npm test                                     # includes six deterministic hanchans
npm run bots:soak                            # 1 000 hanchans
npm run bots:soak -- --games 100000          # the overnight run
npm run bots:soak -- --collect               # also write rare-situation fixtures
npm run bots:soak -- --levels easy,hard,normal,hard
npm run bots:soak -- --only soak-417         # replay one game
```

The soak is single-process on purpose. The work is embarrassingly parallel, so N shells with
different `--seed` prefixes is all the parallelism it needs and none of the complexity.

## What the harness is, and what it is not

`harness.ts` plays the part M3's `Table` actor will: it gathers the seats that owe a decision,
prompts each with exactly its legal options, waits, then applies the answers in seat order and drops
the ones the earlier answers made stale.

What it is **not** is that actor. It has no clock, no queue, no sockets and no persistence. What it
does have is the part that matters for coverage:

- seats are reached **only** through `SeatAgent`, and see **only** a `Prompt` and a `PlayerView`;
- answers come back as wire `Action`s and go through `resolveEngineAction`, the same conversion a
  socket payload will;
- the engine's invariants run inside `applyAction` outside production, so tile conservation, score
  conservation and hand sizes are checked after every single action.

If a bot can play a hanchan here, the only thing M3 adds is the transport.

## Determinism

Same seed in, same game out — including the bots' own randomness. Each seat's policy gets
`prng(seed:bot:N)` and its pacing gets `prng(seed:pace:N)`, so a failure prints one string that
reproduces it exactly, and seat 0 making a different choice does not shift seat 3's stream.

This is the whole reason the soak is worth running. A soak failure you cannot replay is a rumour.

## Fixtures

`fixtures.ts` watches every hand go by and keeps the ones that reached a situation ordinary play
almost never does. A fixture is not a recording of what the bots did — it is the seed, the
game-scoped state the hand started from, and the exact action sequence, plus the outcome the engine
produced:

```jsonc
{
  "situation": "triple_ron",
  "note": "three ron declarations abort the hand",
  "seed": "nightly-d-674",
  "handIndex": 2,
  "start": { "round": 0, "kyoku": 3, "honba": 0, "dealer": 2, "riichiSticks": 0, "scores": [...] },
  "actions": [{"seat":2,"action":{"type":"draw"}}, ...],
  "expect": { "kind": "ryuukyoku", "reason": "sanchahou", "scoreDeltas": [0, 0, 0, 0], ... }
}
```

`rare-fixtures.test.ts` rebuilds the wall from the seed, replays every action, and asserts both that
the situation still arises and that it still pays exactly what it paid. Nothing about the bot policy
is involved, so a fixture survives every future change to it — `baseline_v2` will play these hands
differently and the fixtures will still hold the engine to the same numbers.

To re-collect one, delete its file and run the soak with `--collect`; existing files are never
overwritten, because a committed fixture is a regression test and a newer triple ron is not a reason
to throw away the one the suite has been guarding with.

They are **found rather than written**, and the rates from the M2 soak are why. Over 1 058 024
hands: a triple ron turns up about once in ten thousand hands, a suukaikan once in fifteen thousand,
and a nagashi mangan **once in the whole run**. Nobody was going to hand-write that one.

| Situation      | In 1 058 024 hands |
| -------------- | -----------------: |
| nagashi mangan |                  1 |
| suukaikan      |                 72 |
| sanchahou      |                106 |
| yakuman        |                443 |
| chankan        |              1 122 |

## Why bots are test infrastructure first

A table of four bots plays a full hanchan in about half a second. That is the only practical way to
reach a sanchahou, a suukaikan, or a nagashi mangan — the paths where scoring bugs hide and where no
one would think to hand-write a fixture. It is also the load test (M6) and the soak, and it is why
`docs/10-bots.md` §6 puts the baseline bot before the UI.
