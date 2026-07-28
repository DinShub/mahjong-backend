# mahjong-backend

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

## Layout

```
src/
├── contracts/   FE/BE contract — the source of truth for everything on the wire
├── engine/      pure game engine                                      [M1]
├── infra/       config (zod-validated env), logging (pino), mongo
└── modules/     health, game (socket gateway); auth/tables/…          [M3]
```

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
engine works in `TileId` (`0…135`) and will define its own action type in M1; the gateway converts,
because resolving `"5m"` to a specific copy needs the player's hand and so cannot live in a pure
contract.

## Deployment

Plain Node process — no containers:

```bash
npm ci --omit=dev && npm run build && node dist/main.js
```

Configuration is environment variables only (see `.env.example`); the process refuses to start if
any is missing or malformed, listing every problem at once.

## Testing

| Level | Where                                                          |
| ----- | -------------------------------------------------------------- |
| Unit  | `src/**/*.spec.ts`                                             |
| E2E   | `test/*.e2e.test.ts` — real Fastify app, real socket.io client |
| Boot  | `npm run smoke` — the built artifact under real Node ESM       |

Coverage thresholds are enforced by vitest: 70% globally, 90% for `src/contracts/**`. The engine's
own ≥95% gate arrives with M1.
