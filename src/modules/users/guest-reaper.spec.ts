import { describe, expect, it } from 'vitest';

import { loadConfig } from '@infra/config/app-config.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import { MemoryStore, MemoryUsersRepository } from '@infra/mongo/memory-repositories.js';
import { emptyStats } from '@infra/mongo/player-stats.js';

import {
  GUEST_INACTIVITY_DAYS,
  GUEST_MIN_GAMES,
  GuestReaperService,
} from './guest-reaper.service.js';

const config = loadConfig({
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:1/x',
  MONGODB_DB: 'x',
  JWT_ACCESS_SECRET: 'a'.repeat(40),
  JWT_REFRESH_SECRET: 'b'.repeat(40),
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
  LOG_LEVEL: 'silent',
});

const NOW = new Date('2026-07-29T00:00:00Z');
const LONG_AGO = new Date(NOW.getTime() - (GUEST_INACTIVITY_DAYS + 1) * 86_400_000);
const RECENTLY = new Date(NOW.getTime() - 30 * 86_400_000);

describe('GuestReaperService', () => {
  async function harness(): Promise<{ store: MemoryStore; reaper: GuestReaperService }> {
    const store = new MemoryStore();
    const users = new MemoryUsersRepository(store);
    return Promise.resolve({
      store,
      reaper: new GuestReaperService(users, config, new AppLogger(config)),
    });
  }

  it('deletes an inactive guest who barely played', async () => {
    const { store, reaper } = await harness();
    const users = new MemoryUsersRepository(store);
    const guest = await users.create({ displayName: 'Guest-0001', isGuest: true });
    await users.touchLastSeen(guest.id, LONG_AGO);

    expect(await reaper.reapOnce(NOW)).toBe(1);
    expect(await users.findById(guest.id)).toBeNull();
  });

  it('keeps a guest who has played, however long they have been away', async () => {
    const { store, reaper } = await harness();
    const users = new MemoryUsersRepository(store);
    const regular = await users.create({ displayName: 'Guest-0002', isGuest: true });
    await users.touchLastSeen(regular.id, LONG_AGO);
    store.playerStats.set(regular.id, { ...emptyStats(regular.id, NOW), games: GUEST_MIN_GAMES });

    // `docs/09-database.md` reaps guests *"with fewer than 3 games"*; three is a history, and
    // deleting it would orphan `games.players[].userId` for everyone they played with.
    expect(await reaper.reapOnce(NOW)).toBe(0);
    expect(await users.findById(regular.id)).not.toBeNull();
  });

  it('keeps a guest who was here recently', async () => {
    const { store, reaper } = await harness();
    const users = new MemoryUsersRepository(store);
    const active = await users.create({ displayName: 'Guest-0003', isGuest: true });
    await users.touchLastSeen(active.id, RECENTLY);

    expect(await reaper.reapOnce(NOW)).toBe(0);
    expect(await users.findById(active.id)).not.toBeNull();
  });

  it('never touches a registered account', async () => {
    const { store, reaper } = await harness();
    const users = new MemoryUsersRepository(store);
    const member = await users.create({
      displayName: 'Sakura',
      email: 'sakura@example.com',
      passwordHash: 'hash',
      isGuest: false,
    });
    await users.touchLastSeen(member.id, LONG_AGO);

    expect(await reaper.reapOnce(NOW)).toBe(0);
    expect(await users.findById(member.id)).not.toBeNull();
  });

  it('does nothing on an empty database', async () => {
    const { reaper } = await harness();
    expect(await reaper.reapOnce(NOW)).toBe(0);
  });
});
