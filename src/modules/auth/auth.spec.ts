import { JwtService } from '@nestjs/jwt';
import { beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '@infra/config/app-config.js';
import type { AppConfig } from '@infra/config/app-config.js';
import {
  MemoryRefreshTokensRepository,
  MemoryStore,
  MemoryUsersRepository,
} from '@infra/mongo/memory-repositories.js';

import type { AuthError } from './auth.service.js';
import { AuthService } from './auth.service.js';
import { checkDisplayName, generateGuestName } from './display-name.js';
import { checkPassword, hashPassword, needsRehash, verifyPassword } from './password.js';
import { RefreshError, TokensService, sha256 } from './tokens.service.js';

const ENV = {
  NODE_ENV: 'test',
  PORT: '3000',
  MONGODB_URI: 'mongodb://127.0.0.1:1/x',
  MONGODB_DB: 'x',
  JWT_ACCESS_SECRET: 'access-secret-access-secret-access-secret',
  JWT_REFRESH_SECRET: 'refresh-secret-refresh-secret-refresh-secret',
  JWT_ACCESS_TTL_SECONDS: '900',
  JWT_REFRESH_TTL_DAYS: '60',
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
  LOG_LEVEL: 'silent',
};

const GOOD_PASSWORD = 'correct-horse-battery-staple-7';

interface Harness {
  auth: AuthService;
  tokens: TokensService;
  users: MemoryUsersRepository;
  refreshTokens: MemoryRefreshTokensRepository;
  store: MemoryStore;
  config: AppConfig;
}

function harness(): Harness {
  const config = loadConfig(ENV);
  const store = new MemoryStore();
  const users = new MemoryUsersRepository(store);
  const refreshTokens = new MemoryRefreshTokensRepository(store);
  const tokens = new TokensService(new JwtService({}), config, refreshTokens);
  return {
    auth: new AuthService(users, tokens, config),
    tokens,
    users,
    refreshTokens,
    store,
    config,
  };
}

describe('password policy', () => {
  it('rejects the failures the policy names, one reason each', () => {
    expect(checkPassword('short').problems).toContain('too-short');
    expect(checkPassword('a'.repeat(200)).problems).toContain('too-long');
    // Leet undone and short padding ignored, so the usual dressing-up does not get past it.
    expect(checkPassword('P@ssw0rd-123').problems).toContain('breached');
    expect(checkPassword('sunshine2024!').problems).toContain('breached');
    expect(checkPassword('correcthorsebattery').problems).not.toContain('breached');
    expect(checkPassword('aaaaaaaaaaaaaa').problems).toContain('not-enough-variety');
    expect(checkPassword('sakura-is-great-2', ['Sakura']).problems).toContain(
      'contains-identifier',
    );
  });

  it('accepts a passphrase', () => {
    expect(checkPassword(GOOD_PASSWORD, ['Kaito', 'kaito']).ok).toBe(true);
  });

  it('round-trips an argon2id hash and rejects the wrong password', async () => {
    const hash = await hashPassword(GOOD_PASSWORD);
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, GOOD_PASSWORD)).toBe(true);
    expect(await verifyPassword(hash, `${GOOD_PASSWORD}!`)).toBe(false);
    // A corrupted row fails the login, not the request pipeline.
    expect(await verifyPassword('not-a-hash', GOOD_PASSWORD)).toBe(false);
  });

  it('re-hashes only what was made with weaker parameters', async () => {
    expect(needsRehash(await hashPassword(GOOD_PASSWORD))).toBe(false);
    expect(needsRehash('$argon2id$v=19$m=4096,t=1,p=1$c2FsdA$aGFzaA')).toBe(true);
    expect(needsRehash('$2b$12$something-bcrypt')).toBe(true);
  });
});

describe('display names', () => {
  it('enforces the documented shape', () => {
    expect(checkDisplayName('Sakura').ok).toBe(true);
    expect(checkDisplayName('河童 太郎').ok).toBe(true);
    expect(checkDisplayName('ab').problems).toContain('too-short');
    expect(checkDisplayName('a  b').problems).toContain('illegal-characters');
    expect(checkDisplayName(' leading').problems).toContain('illegal-characters');
    expect(checkDisplayName('Guest-1234').problems).toContain('reserved');
    // A human may not take a name that reads as a bot — docs/10-bots.md §5 cuts both ways.
    expect(checkDisplayName('Bot (Normal) 1').problems).toContain('reserved');
    expect(checkDisplayName('admin panel').problems).toContain('profanity');
  });

  it('generates guest names in the reserved namespace', () => {
    expect(generateGuestName(() => 42)).toBe('Guest-0042');
    expect(checkDisplayName(generateGuestName(() => 42)).problems).toContain('reserved');
  });
});

describe('AuthService', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('creates a guest with no input and issues a usable pair', async () => {
    const result = await h.auth.createGuest('vitest');
    expect(result.user.isGuest).toBe(true);
    expect(result.user.displayName).toMatch(/^Guest-\d{4}$/);
    expect(result.user.email).toBeNull();
    expect(result.expiresIn).toBe(900);

    const authenticated = await h.auth.authenticate(result.accessToken);
    expect(authenticated?.id).toBe(result.user.id);
  });

  it('registers, then logs in with the same credentials', async () => {
    await h.auth.register(
      { email: 'Kaito@Example.com', password: GOOD_PASSWORD, displayName: 'Kaito' },
      'vitest',
    );
    // Registration lower-cases; login must find it by the same rule.
    const login = await h.auth.login({ email: 'kaito@example.com', password: GOOD_PASSWORD }, 'v');
    expect(login.user.displayName).toBe('Kaito');
    expect(login.user.isGuest).toBe(false);
  });

  it('gives the same answer for an unknown address and a wrong password', async () => {
    await h.auth.register(
      { email: 'kaito@example.com', password: GOOD_PASSWORD, displayName: 'Kaito' },
      'v',
    );
    const wrongPassword = await h.auth
      .login({ email: 'kaito@example.com', password: 'wrong-password-entirely' }, 'v')
      .catch((error: unknown) => error);
    const unknownEmail = await h.auth
      .login({ email: 'nobody@example.com', password: GOOD_PASSWORD }, 'v')
      .catch((error: unknown) => error);

    expect((wrongPassword as AuthError).failure).toBe('invalid-credentials');
    expect((unknownEmail as AuthError).failure).toBe('invalid-credentials');
    expect((unknownEmail as AuthError).message).toBe((wrongPassword as AuthError).message);
  });

  it('refuses a weak password and a taken name before touching the store', async () => {
    await expect(
      h.auth.register(
        { email: 'a@example.com', password: 'password1234', displayName: 'Aiko' },
        'v',
      ),
    ).rejects.toMatchObject({ failure: 'weak-password' });

    await h.auth.register(
      { email: 'b@example.com', password: GOOD_PASSWORD, displayName: 'Aiko' },
      'v',
    );
    await expect(
      h.auth.register(
        { email: 'c@example.com', password: GOOD_PASSWORD, displayName: 'aiko' },
        'v',
      ),
    ).rejects.toMatchObject({ failure: 'display-name-taken' });
    await expect(
      h.auth.register(
        { email: 'b@example.com', password: GOOD_PASSWORD, displayName: 'Other' },
        'v',
      ),
    ).rejects.toMatchObject({ failure: 'email-taken' });
  });

  it('upgrades a guest in place and invalidates its old tokens', async () => {
    const guest = await h.auth.createGuest('v');
    const upgraded = await h.auth.upgrade(
      guest.user.id,
      { email: 'hinata@example.com', password: GOOD_PASSWORD, displayName: 'Hinata' },
      'v',
    );

    // The id survives, which is what keeps `games.players[].userId` pointing somewhere.
    expect(upgraded.user.id).toBe(guest.user.id);
    expect(upgraded.user.isGuest).toBe(false);
    expect(upgraded.user.displayName).toBe('Hinata');

    // The guest's access token said `isGuest: true` and is still within its fifteen minutes;
    // the version bump is what stops a socket believing it.
    expect(await h.auth.authenticate(guest.accessToken)).toBeNull();
    expect(await h.auth.authenticate(upgraded.accessToken)).not.toBeNull();

    await expect(
      h.auth.upgrade(guest.user.id, { email: 'x@example.com', password: GOOD_PASSWORD }, 'v'),
    ).rejects.toMatchObject({ failure: 'not-a-guest' });
  });

  it('rotates refresh tokens and kills the family on reuse', async () => {
    const first = await h.auth.createGuest('v');
    const second = await h.auth.refresh(first.refreshToken, 'v');
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(second.user.id).toBe(first.user.id);

    // Replaying the rotated token is either a race or a theft; both revoke the family — so the
    // *live* token dies with it, which is the point. A thief and the victim log in again together.
    await expect(h.auth.refresh(first.refreshToken, 'v')).rejects.toMatchObject({
      failure: 'reused',
    });
    await expect(h.auth.refresh(second.refreshToken, 'v')).rejects.toBeInstanceOf(RefreshError);
  });

  it('stores only a hash of the refresh token', async () => {
    const result = await h.auth.createGuest('v');
    const stored = [...h.store.refreshTokens.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]?.tokenHash).toBe(sha256(result.refreshToken));
    // The token itself must appear nowhere in the row.
    expect(JSON.stringify(stored[0])).not.toContain(result.refreshToken);
  });

  it('rejects a refresh token signed with the access secret', async () => {
    const forged = await new JwtService({}).signAsync(
      { sub: 'x', fam: 'y', jti: 'z' },
      { secret: h.config.jwt.accessSecret, expiresIn: 60 },
    );
    // Signature first, so a foreign token never reaches the database.
    await expect(h.auth.refresh(forged, 'v')).rejects.toMatchObject({ failure: 'malformed' });
  });

  it('logs every session out when the password changes', async () => {
    const registered = await h.auth.register(
      { email: 'kaito@example.com', password: GOOD_PASSWORD, displayName: 'Kaito' },
      'v',
    );
    const otherDevice = await h.auth.login(
      { email: 'kaito@example.com', password: GOOD_PASSWORD },
      'v',
    );

    const changed = await h.auth.changePassword(
      registered.user.id,
      { currentPassword: GOOD_PASSWORD, newPassword: 'a-completely-different-phrase-9' },
      'v',
    );

    // `tokenVersion` invalidates the access tokens…
    expect(await h.auth.authenticate(registered.accessToken)).toBeNull();
    expect(await h.auth.authenticate(otherDevice.accessToken)).toBeNull();
    // …and revoking the family stops them being re-minted.
    await expect(h.auth.refresh(otherDevice.refreshToken, 'v')).rejects.toBeInstanceOf(
      RefreshError,
    );
    expect(await h.auth.authenticate(changed.accessToken)).not.toBeNull();

    await expect(
      h.auth.changePassword(
        registered.user.id,
        { currentPassword: GOOD_PASSWORD, newPassword: 'yet-another-phrase-11' },
        'v',
      ),
    ).rejects.toMatchObject({ failure: 'invalid-credentials' });
  });

  it('refuses a suspended account and a deleted one', async () => {
    const user = await h.auth.register(
      { email: 'kaito@example.com', password: GOOD_PASSWORD, displayName: 'Kaito' },
      'v',
    );
    await h.users.update(user.user.id, { status: 'suspended' });

    await expect(
      h.auth.login({ email: 'kaito@example.com', password: GOOD_PASSWORD }, 'v'),
    ).rejects.toMatchObject({ failure: 'account-disabled' });
    expect(await h.auth.authenticate(user.accessToken)).toBeNull();
    await expect(h.auth.refresh(user.refreshToken, 'v')).rejects.toMatchObject({
      failure: 'user-gone',
    });
  });

  it('logs out idempotently', async () => {
    const guest = await h.auth.createGuest('v');
    await h.auth.logout(guest.refreshToken);
    await h.auth.logout(guest.refreshToken);
    await h.auth.logout(undefined);
    await expect(h.auth.refresh(guest.refreshToken, 'v')).rejects.toMatchObject({
      failure: 'reused',
    });
  });
});
