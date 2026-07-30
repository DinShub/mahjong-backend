/**
 * One human, three bots — the shape most games will actually have.
 *
 * Spec: `docs/05-realtime-protocol.md` §3 (`table:create` — *"the creator takes the first seat they
 * can"*) and `docs/10-bots.md` §5 (a bot-filled table is a normal table).
 *
 * This exists because of a bug the four-human e2e could not see. That test creates a table with
 * four `open` seats, so the creator is always seated; a client sending three bots and a `locked`
 * chair got a table with **nowhere for the person who made it**. They were not seated, so no seat
 * was theirs to ready, and `table:start` filled the last chair with a fourth bot. Four bots then
 * played a game its creator could only watch, and nothing anywhere reported an error.
 *
 * So the case under test is not "bots work" — it is *"the human who made the table is playing in
 * it"*, plus the refusal that stops the bad payload from ever producing a table again.
 */

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryStore } from '../src/infra/mongo/memory-repositories.js';
import { TestClient, waitFor } from './support/client.js';
import { createTestApp, listen } from './support/test-app.js';

const SOLO_SEATS = [
  { fill: 'open' as const },
  { fill: 'bot' as const, botLevel: 'normal' as const },
  { fill: 'bot' as const, botLevel: 'normal' as const },
  { fill: 'bot' as const, botLevel: 'normal' as const },
];

describe('one human against three bots (e2e)', () => {
  let app: NestFastifyApplication | null = null;
  let client: TestClient | null = null;

  async function boot(): Promise<{ client: TestClient; url: string }> {
    app = await createTestApp({ store: new MemoryStore() });
    const url = await listen(app);
    client = await TestClient.connect(url, { autoplay: true });
    return { client, url };
  }

  afterEach(async () => {
    client?.disconnect();
    client = null;
    await app?.close();
    app = null;
  });

  it('seats the creator, and they play the game rather than watch it', async () => {
    const { client: me } = await boot();

    const created = await me.emit<{ tableId: string; inviteCode?: string }>('table:create', {
      length: 'tonpuusen',
      seats: SOLO_SEATS,
      private: true,
    });
    expect(created.ok, 'table:create was refused').toBe(true);
    if (!created.ok) return;

    const tableId = created.tableId;
    me.activeTableId = tableId;
    expect(created.inviteCode, 'a private table has an invite code').toBeTypeOf('string');

    await waitFor(() => me.tableStates.length > 0, 'the table state');
    const state = me.tableStates.at(-1)!;

    // The bug in one assertion: a seat at this table belongs to the person who made it.
    const mine = state.seats.find((seat) => seat.player?.userId === me.userId);
    expect(mine, 'the creator is not seated at their own table').toBeDefined();
    expect(mine?.player?.isBot).toBe(false);

    // …and the other three are bots, labelled as bots.
    const bots = state.seats.filter((seat) => seat.player?.isBot === true);
    expect(bots).toHaveLength(3);
    expect(bots.every((seat) => seat.player?.botLevel === 'normal')).toBe(true);

    const ready = await me.emit('table:ready', { tableId, ready: true });
    expect(ready.ok).toBe(true);

    // Being *asked* for a decision is what playing means; a spectator is never prompted.
    await waitFor(() => me.prompts.length > 0, 'the first prompt', 30_000);
    expect(me.prompts[0]?.seat).toBe(mine?.seat);
    expect(me.prompts[0]?.options.length).toBeGreaterThan(0);

    // Bots run at `BOT_PACING=instant` here (see `test/support/test-app.ts`), so this is a few
    // seconds rather than the ~200 the shipped pacing takes. The budget stays generous on purpose:
    // if that ever stops being wired through, this fails slowly instead of hanging the suite.
    await waitFor(() => me.ended !== null, 'the game to end', 120_000);
    expect(me.ended?.placements).toHaveLength(4);
    // The human's seat is in the placings, and the game was theirs to play.
    expect(me.ended?.placements.some((place) => place.seat === mine?.seat)).toBe(true);
    expect(me.prompts.length).toBeGreaterThan(10);
  }, 180_000);

  it('hands a leaver’s seat to a bot instead of leaving a chair nobody is in', async () => {
    // A short grace so the handover is observable: the point under test is that the table is *told*
    // at all, not how long it waits afterwards.
    app = await createTestApp({ store: new MemoryStore(), env: { DISCONNECT_GRACE_SECONDS: '1' } });
    const url = await listen(app);
    const me = await TestClient.connect(url, { autoplay: true });
    client = me;
    const stayer = await TestClient.connect(url, { autoplay: true });

    try {
      const created = await me.emit<{ tableId: string }>('table:create', {
        length: 'tonpuusen',
        seats: [
          { fill: 'open' },
          { fill: 'open' },
          { fill: 'bot', botLevel: 'normal' },
          { fill: 'bot', botLevel: 'normal' },
        ],
        private: true,
      });
      expect(created.ok, 'table:create was refused').toBe(true);
      if (!created.ok) return;
      const { tableId } = created;

      const joined = await stayer.emit('table:join', { tableId });
      expect(joined.ok).toBe(true);
      me.activeTableId = tableId;
      stayer.activeTableId = tableId;

      await me.emit('table:ready', { tableId, ready: true });
      await stayer.emit('table:ready', { tableId, ready: true });
      await waitFor(() => me.prompts.length > 0, 'the first prompt', 30_000);

      // A client is only ever prompted for its own seat, so this is theirs.
      const mySeat = me.prompts[0]?.seat ?? null;
      expect(mySeat, 'the leaver holds a seat').not.toBeNull();

      const left = await me.emit('table:leave', { tableId });
      expect(left.ok).toBe(true);

      // The seat goes to a bot. Before, `table:leave` detached the socket and told the table
      // nothing, so the seat still read as online: every one of its turns then burned the whole
      // clock, three times over, before AFK noticed. Leaving is a disconnect, and now it says so.
      await waitFor(
        () => stayer.afk.some((event) => event.seat === mySeat && event.takenOverByBot),
        'the seat to be taken over',
        8_000,
      );

      // …and the game the other player is still in carries on to the end.
      await waitFor(() => stayer.ended !== null, 'the game to end', 120_000);
      expect(stayer.ended?.placements).toHaveLength(4);
    } finally {
      stayer.disconnect();
    }
  }, 180_000);

  it('refuses a table with no seat for its creator', async () => {
    const { client: me } = await boot();

    const created = await me.emit('table:create', {
      length: 'tonpuusen',
      // What the lobby used to send: the host's chair closed, everything else a bot.
      seats: [
        { fill: 'locked' },
        { fill: 'bot', botLevel: 'normal' },
        { fill: 'bot', botLevel: 'normal' },
        { fill: 'bot', botLevel: 'normal' },
      ],
      private: true,
    });

    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error.code).toBe('ILLEGAL_ACTION');
    expect(created.error.message).toMatch(/open/);
  }, 60_000);
});
