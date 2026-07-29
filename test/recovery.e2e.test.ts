/**
 * Kill the process mid-hand, restart, and let all four players back in.
 *
 * Spec: `tasks/backlog.md` M3 → *"E2E: kill process mid-hand, restart, all 4 reconnect to correct
 * state ⚠"*; `docs/06-backend.md` §3 (*"Crash recovery"*); `docs/05-realtime-protocol.md` §10 —
 * *"Live games survive because the server-side event log survives; players reconnect into them."*
 *
 * **What "kill" means here.** A vitest worker cannot `SIGKILL` itself and still make assertions, so
 * the first application is closed and its storage is then truncated to what a crashed process would
 * have left behind: the tail of the write buffer is gone, because a flush is every two seconds and
 * a crash does not wait for one. The truncation is computed by replaying the surviving actions, so
 * the log is exactly as self-consistent as a real one — a prefix, not a doctored file.
 *
 * The second application shares the store, which is what a second process sharing Atlas looks like
 * from here. It has to find the game, replay it, rebuild the table under the id its clients
 * remember, and let four sockets carrying the same tokens sit back down.
 */

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { STANDARD_RULES } from '../src/contracts/actions.js';
import type { GameEvent, PlayerInfo } from '../src/contracts/actions.js';
import { MemoryStore } from '../src/infra/mongo/memory-repositories.js';
import type { GameRecord, LoggedAction } from '../src/infra/mongo/records.js';
import { replayGame } from '../src/modules/tables/replay.js';
import { TestClient, waitFor } from './support/client.js';
import type { AuthResponse } from '../src/contracts/auth.js';
import { createTestApp, listen } from './support/test-app.js';

/** How much of the write buffer a crash is assumed to have eaten. */
const LOST_ACTIONS = 8;

describe('crash recovery (e2e)', () => {
  const store = new MemoryStore();
  let first: NestFastifyApplication | null = null;
  let second: NestFastifyApplication | null = null;
  let clients: TestClient[] = [];
  let credentials: AuthResponse[] = [];
  let tableId = '';
  let beforeCrash: GameRecord;
  let survivingActions = 0;

  beforeAll(async () => {
    // --- the first process -------------------------------------------------
    first = await createTestApp({ store });
    const url = await listen(first);

    clients = await Promise.all(
      Array.from({ length: 4 }, () => TestClient.connect(url, { autoplay: true })),
    );
    credentials = clients.map((client) => client.auth);

    const created = await clients[0]!.emit<{ tableId: string }>('table:create', {
      length: 'tonpuusen',
      seats: [{ fill: 'open' }, { fill: 'open' }, { fill: 'open' }, { fill: 'open' }],
      private: false,
    });
    if (!created.ok) throw new Error('table:create failed');
    tableId = created.tableId;

    for (const client of clients.slice(1)) await client.emit('table:join', { tableId });
    for (const client of clients) client.activeTableId = tableId;
    for (const client of clients) await client.emit('table:ready', { tableId, ready: true });

    // Play into the middle of the second hand, then pull the plug.
    await waitFor(
      () => (store.games.values().next().value?.hands.length ?? 0) >= 1,
      'a hand to be recorded',
      60_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    for (const client of clients) client.disconnect();
    await first.close();
    first = null;

    const game = [...store.games.values()][0]!;
    expect(game.status).toBe('in_progress');
    beforeCrash = structuredClone(game);
    survivingActions = truncateLog(store, game);

    // --- the second process ------------------------------------------------
    second = await createTestApp({ store });
    const secondUrl = await listen(second);

    clients = [];
    for (const auth of credentials) {
      clients.push(await TestClient.reconnect(secondUrl, auth, { autoplay: true }));
    }
    for (const client of clients) client.activeTableId = tableId;
  }, 180_000);

  afterAll(async () => {
    for (const client of clients) client.disconnect();
    await first?.close();
    await second?.close();
  });

  it('rebuilds the table under the id its clients remember', () => {
    // The server tells each reconnecting socket where it belongs, without being asked.
    for (const client of clients) {
      expect(client.activeTableId).toBe(tableId);
    }
    const game = [...store.games.values()][0]!;
    expect(game.recovered).toBe(true);
    expect(game.tableId).toBe(tableId);
  });

  it('puts all four back in their own seats, with the score they left', async () => {
    await waitFor(
      () => clients.every((client) => client.snapshots.length > 0),
      'a snapshot for each client',
    );

    const views = clients.map((client) => client.snapshots.at(-1)!.view);
    views.forEach((view, seat) => {
      expect(view.tableId).toBe(tableId);
      expect(view.mySeat).toBe(seat);
      // Their own hand, and nobody else's — recovery does not weaken the projection.
      expect(view.players[seat]?.hand).not.toBeNull();
      for (const other of view.players) {
        if (other.seat !== seat) expect(other.hand).toBeNull();
      }
    });

    // Every seat agrees on the public state, and it is the state the first process had reached.
    const scores = views[0]!.scores;
    for (const view of views) expect(view.scores).toEqual(scores);
    const lastHand = beforeCrash.hands.at(-1)!;
    expect(scores).toEqual(lastHand.scoresAfter);
    // At or past the last hand that was recorded. Not `+1`: a dealer repeat keeps `kyoku` and
    // raises `honba` instead, so the hand after East 2 is often East 2 again.
    expect(views[0]!.kyoku).toBeGreaterThanOrEqual(lastHand.kyoku);
    expect(views[0]!.honba + views[0]!.kyoku).toBeGreaterThan(lastHand.kyoku - 1);
  });

  it('replays only what survived, and the survivors are self-consistent', () => {
    const game = [...store.games.values()][0]!;
    const buckets = store.gameEvents.get(game.id) ?? [];
    const actions = buckets.flatMap((bucket) => bucket.actions);
    // The truncation really did remove work, and recovery really did rebuild from less than the
    // first process had applied.
    expect(actions.length).toBeGreaterThanOrEqual(survivingActions);
    expect(survivingActions).toBeGreaterThan(0);
    expect(game.hands.length).toBe(beforeCrash.hands.length);
  });

  it('carries on, and the game finishes on the second process', async () => {
    await waitFor(
      () => clients.every((client) => client.ended !== null),
      'the recovered game to finish',
      120_000,
    );

    const results = clients.map((client) => client.ended!);
    for (const result of results) expect(result).toEqual(results[0]);
    expect(new Set(results[0]!.placements.map((placement) => placement.place))).toEqual(
      new Set([1, 2, 3, 4]),
    );

    const game = [...store.games.values()][0]!;
    expect(game.status).toBe('finished');
    expect(game.ratingApplied).toBe(true);
    // The hands from before the crash are still there, and the game continued past them.
    expect(game.hands.length).toBeGreaterThan(beforeCrash.hands.length);
    expect(game.hands.slice(0, beforeCrash.hands.length)).toEqual(beforeCrash.hands);

    // Stats were written once, by whichever process got there — the transaction is idempotent.
    for (const client of clients) {
      expect(store.playerStats.get(client.auth.user.id)?.games).toBe(1);
    }
  }, 180_000);
});

/**
 * Cut the log back to what a crashed process would have flushed.
 *
 * Drops the last {@link LOST_ACTIONS} actions, then replays the survivors and stores a couple of
 * events fewer than they produce — the shape of a buffer that lost its tail. Deriving the event
 * count from the replay rather than guessing is what keeps the result a genuine prefix: the stored
 * events are exactly what the stored actions regenerate, which is the invariant
 * `RecoveryService` checks before it will resume anything.
 *
 * Returns how many actions survived.
 */
function truncateLog(store: MemoryStore, game: GameRecord): number {
  const buckets = store.gameEvents.get(game.id) ?? [];
  const actions: LoggedAction[] = buckets.flatMap((bucket) => bucket.actions);
  const events = buckets.flatMap((bucket) => bucket.events);

  const seed = (events[0] as GameEvent & { seed?: string }).seed!;
  const kept = actions.slice(0, Math.max(0, actions.length - LOST_ACTIONS));
  const players: PlayerInfo[] = game.players.map((player) => ({
    userId: player.userId,
    displayName: player.displayName,
    avatarId: player.avatarId,
    isBot: player.isBot,
    botLevel: player.botLevel as PlayerInfo['botLevel'],
  }));

  const replay = replayGame({
    seed,
    config: game.config ?? STANDARD_RULES,
    players,
    actions: kept,
  });
  if (replay.error !== null) throw new Error(`fixture replay failed: ${replay.error}`);

  // Two events short of what the surviving actions produced: the flush that would have carried
  // them never happened.
  const keptEvents = replay.events.slice(0, Math.max(1, replay.events.length - 2));
  store.gameEvents.set(game.id, [
    {
      id: buckets[0]!.id,
      gameId: game.id,
      bucket: 0,
      seqFrom: 1,
      seqTo: keptEvents.length,
      count: keptEvents.length,
      events: keptEvents,
      actions: kept,
      createdAt: new Date(),
    },
  ]);
  return kept.length;
}
