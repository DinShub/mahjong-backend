/**
 * The M5 read surface, over real HTTP, through the real guards.
 *
 * `src/modules/stats/stats.spec.ts` exercises the *service*, which is the right place for the
 * projections and for the finished-games-only rule. It cannot see the layer this file is about:
 * routing, path parameters, and which guard is attached to which route.
 *
 * That gap shipped a broken profile page. `/users/:id/profile` accepts the literal `me` and reads
 * the caller out of `request.user` — but the route carried no guard, so nothing ever populated it
 * and every `/users/me/...` request failed for a caller holding a perfectly valid token. Nothing
 * caught it: the frontend's e2e suite runs against a mock server that answers any `:id`, so the
 * mock was answering a question the real server refused.
 *
 * `app.inject()` rather than a socket or a real port: these are plain requests, and Fastify's
 * injector runs the whole pipeline — guards, pipes, filters — without binding anything.
 */

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { STANDARD_RULES } from '../src/contracts/actions.js';
import { STATS_ROUTES } from '../src/contracts/stats.js';
import type { GameHistoryPage, UserProfile } from '../src/contracts/stats.js';
import { MemoryGamesRepository, MemoryStore } from '../src/infra/mongo/memory-repositories.js';
import { newObjectId } from '../src/infra/mongo/object-id.js';
import { createTestApp } from './support/test-app.js';

interface Injected {
  status: number;
  body: unknown;
}

describe('the stats read surface (e2e)', () => {
  let app: NestFastifyApplication;
  let store: MemoryStore;
  let token: string;
  let userId: string;

  async function get(url: string, bearer?: string): Promise<Injected> {
    const response = await app.inject({
      method: 'GET',
      url,
      headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
    });
    return { status: response.statusCode, body: JSON.parse(response.body || '{}') as unknown };
  }

  beforeAll(async () => {
    store = new MemoryStore();
    app = await createTestApp({ store });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    // A real account, minted the way a real client mints one.
    const guest = await app.inject({ method: 'POST', url: '/auth/guest' });
    const session = JSON.parse(guest.body) as { accessToken: string; user: { id: string } };
    token = session.accessToken;
    userId = session.user.id;
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  describe('the `me` alias', () => {
    /** The regression. This is the exact request the profile page makes on load. */
    it('resolves `me` from the bearer token', async () => {
      const response = await get(STATS_ROUTES.profile('me'), token);
      expect(response.status).toBe(200);
      expect((response.body as UserProfile).userId).toBe(userId);
    });

    it('resolves `me` on the history route too', async () => {
      const response = await get(STATS_ROUTES.games('me'), token);
      expect(response.status).toBe(200);
      expect((response.body as GameHistoryPage).games).toEqual([]);
    });

    it('serves /stats/me', async () => {
      const response = await get(STATS_ROUTES.me, token);
      expect(response.status).toBe(200);
      expect((response.body as UserProfile).userId).toBe(userId);
    });

    it('refuses `me` with no token, and says which of the two it is', async () => {
      // 401, not 404: the id is well-formed, the caller simply has not said who they are.
      expect((await get(STATS_ROUTES.profile('me'))).status).toBe(401);
      expect((await get(STATS_ROUTES.me)).status).toBe(401);
    });

    it('treats an unusable token on a public route as anonymous rather than as an error', async () => {
      // The route is public; a stale token should not turn a readable page into a 401.
      const response = await get(STATS_ROUTES.profile(userId), 'not.a.real.token');
      expect(response.status).toBe(200);
    });
  });

  describe('public reads', () => {
    it('serves another user’s profile without a token', async () => {
      const response = await get(STATS_ROUTES.profile(userId));
      expect(response.status).toBe(200);
      expect((response.body as UserProfile).userId).toBe(userId);
      // Nothing private crosses the wire, token or no token.
      const serialised = JSON.stringify(response.body);
      for (const field of ['email', 'passwordHash', 'tokenVersion', 'rating']) {
        expect(serialised).not.toContain(field);
      }
    });

    it('404s an id that is not a user', async () => {
      expect((await get(STATS_ROUTES.profile(newObjectId()))).status).toBe(404);
      expect((await get(STATS_ROUTES.profile('not-an-id'))).status).toBe(404);
    });

    it('rejects a malformed page cursor rather than ignoring it', async () => {
      expect((await get(`${STATS_ROUTES.games(userId)}?limit=0`)).status).toBe(400);
      expect((await get(`${STATS_ROUTES.games(userId)}?limit=999`)).status).toBe(400);
      expect((await get(`${STATS_ROUTES.games(userId)}?cursor=nope`)).status).toBe(400);
      expect((await get(`${STATS_ROUTES.games(userId)}?limit=5`)).status).toBe(200);
    });
  });

  describe('replays', () => {
    /**
     * The rule `docs/09-database.md` sets in bold, checked at the transport rather than at the
     * service. A status code is what a client actually branches on.
     */
    it('refuses a game that is still in progress, and 404s one that does not exist', async () => {
      const games = new MemoryGamesRepository(store);
      const game = await games.create({
        tableId: newObjectId(),
        config: STANDARD_RULES,
        length: 'hanchan',
        seedHash: 'a'.repeat(64),
        isPrivate: false,
        players: [0, 1, 2, 3].map(() => ({
          userId: null,
          displayName: 'Bot',
          avatarId: 'bot',
          isBot: true,
          botLevel: 'normal',
          startingScore: 25_000,
        })),
      });

      const live = await get(STATS_ROUTES.replay(game.id));
      expect(live.status).toBe(403);
      expect((live.body as { code: string }).code).toBe('GAME_NOT_FINISHED');
      // And the refusal carries none of what the log holds.
      expect(JSON.stringify(live.body)).not.toContain('events');

      expect((await get(STATS_ROUTES.replay(newObjectId()))).status).toBe(404);
      expect((await get(STATS_ROUTES.replay('not-an-id'))).status).toBe(404);
    });
  });
});
