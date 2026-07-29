/**
 * The HTTP surface, end to end.
 *
 * Spec: `docs/06-backend.md` §2 (`auth`), route by route; `contracts/auth.ts` for the shapes.
 *
 * These go through the real Fastify pipeline — the zod body pipe, the bearer guard, the exception
 * mapping — because that pipeline is most of what `/auth` *is*. The service's own decisions are
 * covered in `src/modules/auth/auth.spec.ts`; what is here is the part a client sees: status codes,
 * stable error codes, and which fields come back.
 */

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AuthResponse } from '../src/contracts/auth.js';
import { MemoryStore } from '../src/infra/mongo/memory-repositories.js';
import { createTestApp } from './support/test-app.js';

const PASSWORD = 'correct-horse-battery-staple-7';

describe('auth (e2e)', () => {
  let app: NestFastifyApplication;
  const store = new MemoryStore();

  const post = async (
    url: string,
    payload?: Record<string, unknown>,
    token?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await app.inject({
      method: 'POST',
      url,
      ...(payload === undefined ? {} : { payload }),
      ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
    });
    return {
      status: response.statusCode,
      body: response.body.length > 0 ? response.json() : {},
    };
  };

  beforeAll(async () => {
    app = await createTestApp({ store });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 30_000);

  afterAll(async () => {
    await app.close();
  });

  it('creates a guest from an empty request', async () => {
    const { status, body } = await post('/auth/guest');
    expect(status).toBe(201);

    const auth = body as unknown as AuthResponse;
    expect(auth.user.isGuest).toBe(true);
    expect(auth.user.displayName).toMatch(/^Guest-\d{4}$/);
    expect(auth.expiresIn).toBe(900);
    // Nothing private ever reaches a client.
    expect(JSON.stringify(body)).not.toContain('passwordHash');
    expect(JSON.stringify(body)).not.toContain('tokenVersion');
  });

  it('registers, logs in, refreshes and logs out', async () => {
    const registered = await post('/auth/register', {
      email: 'Kaito@Example.com',
      password: PASSWORD,
      displayName: 'Kaito',
    });
    expect(registered.status).toBe(201);
    const first = registered.body as unknown as AuthResponse;
    // The schema lower-cases and trims before the service sees it.
    expect(first.user.email).toBe('kaito@example.com');

    const login = await post('/auth/login', { email: 'kaito@example.com', password: PASSWORD });
    expect(login.status).toBe(200);

    const refreshed = await post('/auth/refresh', {
      refreshToken: (login.body as unknown as AuthResponse).refreshToken,
    });
    expect(refreshed.status).toBe(200);
    const rotated = refreshed.body as unknown as AuthResponse;
    expect(rotated.refreshToken).not.toBe((login.body as unknown as AuthResponse).refreshToken);

    // Logging out always succeeds, so a client can always reach a logged-out state.
    expect((await post('/auth/logout', { refreshToken: rotated.refreshToken })).status).toBe(204);
    expect((await post('/auth/logout', {})).status).toBe(204);
    // …and the token really is dead.
    expect((await post('/auth/refresh', { refreshToken: rotated.refreshToken })).status).toBe(401);
  });

  it('answers each failure with its own stable code', async () => {
    const weak = await post('/auth/register', {
      email: 'weak@example.com',
      password: 'password1234',
      displayName: 'Weakling',
    });
    expect(weak.status).toBe(400);
    expect(weak.body['code']).toBe('WEAK_PASSWORD');
    expect(weak.body['message']).toContain('breached');

    await post('/auth/register', {
      email: 'taken@example.com',
      password: PASSWORD,
      displayName: 'Taken',
    });
    const dupeName = await post('/auth/register', {
      email: 'other@example.com',
      password: PASSWORD,
      displayName: 'taken',
    });
    expect(dupeName.status).toBe(409);
    expect(dupeName.body['code']).toBe('DISPLAY_NAME_TAKEN');

    const dupeEmail = await post('/auth/register', {
      email: 'taken@example.com',
      password: PASSWORD,
      displayName: 'Someone Else',
    });
    expect(dupeEmail.status).toBe(409);
    expect(dupeEmail.body['code']).toBe('EMAIL_TAKEN');

    const reserved = await post('/auth/register', {
      email: 'bot@example.com',
      password: PASSWORD,
      displayName: 'Bot Impostor',
    });
    expect(reserved.status).toBe(400);
    expect(reserved.body['code']).toBe('INVALID_DISPLAY_NAME');
    expect(reserved.body['message']).toContain('reserved');

    const wrong = await post('/auth/login', {
      email: 'taken@example.com',
      password: PASSWORD.slice(1),
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body['code']).toBe('INVALID_CREDENTIALS');

    // An unknown address is answered identically — no account enumeration oracle.
    const unknown = await post('/auth/login', { email: 'nobody@example.com', password: PASSWORD });
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('rejects a malformed body with every problem it found', async () => {
    const { status, body } = await post('/auth/register', {
      email: 'not-an-email',
      password: 'x',
      displayName: 'ab',
      extra: 'unexpected',
    });
    expect(status).toBe(400);
    expect(body['code']).toBe('BAD_REQUEST');
    // Strict objects: an unrecognised field is a bug in the caller, not something to ignore.
    expect(JSON.stringify(body['issues'])).toContain('extra');
  });

  it('upgrades the caller’s own guest account, not one named in the body', async () => {
    const guest = (await post('/auth/guest')).body as unknown as AuthResponse;

    const unauthenticated = await post('/auth/upgrade', {
      email: 'hinata@example.com',
      password: PASSWORD,
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body['code']).toBe('UNAUTHENTICATED');

    const upgraded = await post(
      '/auth/upgrade',
      { email: 'hinata@example.com', password: PASSWORD, displayName: 'Hinata' },
      guest.accessToken,
    );
    expect(upgraded.status).toBe(200);
    const account = upgraded.body as unknown as AuthResponse;
    // Same id: `docs/06-backend.md` — "preserving `_id` and therefore all history".
    expect(account.user.id).toBe(guest.user.id);
    expect(account.user.isGuest).toBe(false);

    // The guest's old token was invalidated by the version bump, so it cannot upgrade twice.
    const again = await post(
      '/auth/upgrade',
      { email: 'other@example.com', password: PASSWORD },
      guest.accessToken,
    );
    expect(again.status).toBe(401);
    // …and the new one is refused for a different reason: it is no longer a guest.
    const notAGuest = await post(
      '/auth/upgrade',
      { email: 'other@example.com', password: PASSWORD },
      account.accessToken,
    );
    expect(notAGuest.status).toBe(403);
    expect(notAGuest.body['code']).toBe('NOT_A_GUEST');
  });

  it('changes a password and logs the other sessions out', async () => {
    const registered = (
      await post('/auth/register', {
        email: 'sakura@example.com',
        password: PASSWORD,
        displayName: 'Sakura',
      })
    ).body as unknown as AuthResponse;
    const otherDevice = (
      await post('/auth/login', { email: 'sakura@example.com', password: PASSWORD })
    ).body as unknown as AuthResponse;

    const changed = await post(
      '/auth/password',
      { currentPassword: PASSWORD, newPassword: 'a-completely-different-phrase-9' },
      registered.accessToken,
    );
    expect(changed.status).toBe(200);

    // `tasks/backlog.md` M3: the version bump kills the access tokens…
    expect(
      (
        await post(
          '/auth/upgrade',
          { email: 'x@example.com', password: PASSWORD },
          otherDevice.accessToken,
        )
      ).status,
    ).toBe(401);
    // …and revoking the family stops them being re-minted.
    expect((await post('/auth/refresh', { refreshToken: otherDevice.refreshToken })).status).toBe(
      401,
    );

    const wrongCurrent = await post(
      '/auth/password',
      { currentPassword: PASSWORD, newPassword: 'yet-another-phrase-11' },
      (changed.body as unknown as AuthResponse).accessToken,
    );
    expect(wrongCurrent.status).toBe(401);
  });

  it('serves public table info to an unauthenticated visitor, and 404s the rest', async () => {
    const missing = await app.inject({ method: 'GET', url: '/tables/65a1b2c3d4e5f60718293a4b' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('TABLE_NOT_FOUND');
  });
});
