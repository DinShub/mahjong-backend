# mahjong-backend

> [!WARNING]
> **Retired 2026-11.** The project is now a single-player trainer that runs entirely in the browser.
> The engine, the bots, the conformance gate and the soak now live in
> [**mahjong-frontend**](https://github.com/DinShub/mahjong-frontend) (`src/engine/`, `src/bots/`).
> This repository is frozen at tag
> [`v1-multiplayer-final`](https://github.com/DinShub/mahjong-backend/releases/tag/v1-multiplayer-final)
> and takes no further changes. The rest of this README describes the retired multiplayer server.

NestJS (Fastify) API, socket gateway and — from M1 — the pure game engine for the Riichi Mahjong
app. Its own git repository; the specs live in the parent `mahjong-app` repo under `docs/`.

Node 22 LTS, TypeScript strict, ESM.

## Quick start

```bash
npm ci
cp .env.example .env      # then point MONGODB_URI at your Atlas dev cluster
npm run dev               # watch mode on :3000
```

The process starts even when Mongo is unreachable: `/health` stays green, `/health/ready` reports
`not-ready` and the connection retries with backoff. A database blip should make an instance
unready, not crash-loop it.

```bash
curl localhost:3000/health         # {"status":"ok","uptimeSeconds":3,"protocolVersion":1}
curl -i localhost:3000/health/ready # 200 when Mongo answers, 503 while it does not
```

## Scripts

| Script                                 | What                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------- |
| `npm run dev`                          | tsc watch + `node --watch` on the output                                |
| `npm start`                            | build, then run `dist/main.js`                                          |
| `npm run build`                        | `tsc` + `tsc-alias` (rewrites path aliases in the emitted ESM)          |
| `npm run typecheck`                    | `tsc --noEmit` over src, test and scripts                               |
| `npm run lint` / `lint:fix`            | eslint (flat config, type-aware)                                        |
| `npm run format` / `format:check`      | prettier                                                                |
| `npm test` / `test:watch` / `test:cov` | vitest                                                                  |
| `npm run smoke`                        | boots the **built** output and asserts health + a real socket handshake |
| `npm run emit:contracts`               | regenerate `dist-contracts/`                                            |
| `npm run check:contracts`              | fail if `dist-contracts/` is stale                                      |
| `npm run corpus:fetch`                 | download Tenhou logs into `test/corpus/cache/` (gitignored)             |
| `npm run corpus:gate`                  | the M1 gate: replay 10 000 real hands, require zero divergence          |
| `npm run bots:soak`                    | four bots play N hanchans with every assertion on                       |
| `npm run emit:fixtures`                | publish the wire fixtures + a whole-game replay for the frontend        |
| `npm run check:fixtures`               | fail if `dist-fixtures/` is stale                                       |
| `npm run migrate` / `migrate:check`    | create every index in `indexes.ts`; `--check` reports drift             |
| `npm run stats:check`                  | rebuild a sample of `playerStats` and report divergence; exits 1 if any |
| `npm run stats:recompute`              | rebuild and **store** — the backfill path, after a stats bug            |

## Layout

```
src/
├── contracts/   FE/BE contract — the source of truth for everything on the wire
├── engine/      pure game engine                                      [M1]
├── infra/       config (zod-validated env), logging (pino), mongo
└── modules/
    ├── bots/    seat agents + policy registry + baseline_v1           [M2]
    ├── game/    socket gateway
    ├── health/
    ├── stats/   profile, history and replay reads                     [M5]
    └──          auth/tables/matchmaking/users                         [M3]
```

### The read surface

`docs/06-backend.md` §2 splits these across `users`, `replays` and `stats`; they share one module
because they are three projections of the same two collections.

| Route                           | What                                                     |
| ------------------------------- | -------------------------------------------------------- |
| `GET /stats/me`                 | the caller's profile + aggregates. Bearer token required |
| `GET /users/:id/profile`        | a public profile. `:id` may be the literal `me`          |
| `GET /users/:id/games`          | game history, `?limit=&cursor=`                          |
| `GET /replays/:gameId`          | the **whole, unredacted** log — finished games only      |
| `GET /replays/:gameId/download` | the same body as a `.json` attachment                    |

The replay endpoint's status check is the one rule `docs/09-database.md` states in bold, and it runs
before the log is read, so the refusal path never has the secret in memory. `stats.spec.ts` asserts
both the refusal and that the log really does contain every player's hand.

### `contracts/` is special

Zero runtime dependencies beyond zod, imports nothing from `modules/`, `infra/` or `engine/`, and
is lint-enforced to stay that way (plus a unit test that scans the import specifiers). It is the
folder that gets published to the frontend.

```bash
npm run emit:contracts                    # backend:  src/contracts/ -> dist-contracts/
cd ../frontend && npm run sync:contracts  # frontend: dist-contracts/ -> src/app/core/contracts/
```

`dist-contracts/` **is committed** — it makes protocol changes visible in review and lets CI on both
repos detect drift by comparing `manifest.json`'s `contractsHash`. Editing `src/contracts/` without
re-emitting fails CI.

Actions and events in `contracts/` are the **wire** form: tiles are `TileStr` (`"5m"`, `"0p"`). The
engine works in `TileId` (`0…135`) and has its own `EngineAction`. Conversion lives in
`src/engine/view.ts` (`promptOptions` / `resolveEngineAction`), not in `contracts/` and not in the
gateway: resolving `"5m"` to a specific copy needs the player's hand, which makes it a rules
question rather than a transport one.

## Deployment

Plain Node process — no containers:

```bash
npm ci --omit=dev && npm run build && node dist/main.js
```

Configuration is environment variables only (see `.env.example`); the process refuses to start if
any is missing or malformed, listing every problem at once.

## Testing

| Level       | Where                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------- |
| Unit        | `src/**/*.spec.ts`                                                                              |
| E2E         | `test/*.e2e.test.ts` — real Fastify app, real socket.io client                                  |
| Boot        | `npm run smoke` — the built artifact under real Node ESM                                        |
| Conformance | `test/corpus/` — real Tenhou logs replayed through the engine ([README](test/corpus/README.md)) |
| Soak        | `test/bots/` — four bots play until something breaks ([README](test/bots/README.md))            |

Coverage thresholds are enforced by vitest: 70% globally, 90% for `src/contracts/**`, and 95%
lines/statements for `src/engine/**` — the engine is the project's correctness risk.
