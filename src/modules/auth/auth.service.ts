/**
 * The auth service: everything behind `/auth/*` and the socket handshake.
 *
 * Spec: `docs/06-backend.md` §2 (`auth`).
 *
 * Two behaviours here are deliberate and easy to undo by accident.
 *
 * 1. **Login does not say which half was wrong.** An unknown email and a wrong password produce
 *    the same `AuthError('invalid-credentials')`, and an unknown email still pays for one argon2
 *    verification against a dummy hash — otherwise the response time tells an attacker which
 *    addresses are registered, which is an account enumeration oracle whether or not the message
 *    does.
 * 2. **Upgrade converts in place.** `docs/06-backend.md`: *"converts the current guest into a
 *    registered account in place, preserving `_id` and therefore all history"*. A create-and-copy
 *    would orphan every `games.players[].userId` the guest already has.
 */

import { Inject, Injectable } from '@nestjs/common';

import { APP_CONFIG } from '@infra/config/app-config.js';
import type { AppConfig } from '@infra/config/app-config.js';
import { DuplicateKeyError, USERS_REPOSITORY } from '@infra/mongo/repositories.js';
import type { UsersRepository } from '@infra/mongo/repositories.js';
import type { UserRecord } from '@infra/mongo/records.js';

import {
  checkDisplayName,
  describeDisplayNameProblems,
  generateGuestName,
} from './display-name.js';
import {
  checkPassword,
  describeProblems,
  hashPassword,
  needsRehash,
  verifyPassword,
} from './password.js';
import { TokensService } from './tokens.service.js';
import type { TokenPair } from './tokens.service.js';

export type AuthFailure =
  | 'invalid-credentials'
  | 'display-name-taken'
  | 'email-taken'
  | 'weak-password'
  | 'invalid-display-name'
  | 'not-a-guest'
  | 'account-disabled';

export class AuthError extends Error {
  constructor(
    readonly failure: AuthFailure,
    message?: string,
  ) {
    super(message ?? failure);
    this.name = 'AuthError';
  }
}

export interface AuthResult extends TokenPair {
  user: PublicUser;
}

/** What the client is told about itself. Never the hash, never the token version. */
export interface PublicUser {
  id: string;
  displayName: string;
  email: string | null;
  isGuest: boolean;
  avatarId: string;
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    displayName: user.displayName,
    email: user.email,
    isGuest: user.isGuest,
    avatarId: user.avatarId,
  };
}

/**
 * A valid argon2id hash of a value nobody knows.
 *
 * Verified against when the email is unknown, so a login for a non-existent account costs the same
 * ~40 ms as a real one. Computed once at boot rather than per request: the point is the constant
 * cost, and hashing a fresh random string every time would be the same cost with more moving parts.
 */
let dummyHash: Promise<string> | null = null;

@Injectable()
export class AuthService {
  constructor(
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    private readonly tokens: TokensService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    // Derived from a secret so it is stable across a restart but not a constant in the source.
    dummyHash ??= hashPassword(`dummy:${config.jwt.accessSecret}`);
  }

  /**
   * A brand new guest account.
   *
   * `docs/00-overview.md`'s first-run promise is that a player is at a table without a form, so
   * this endpoint takes no input at all. The name is generated and retried on collision, which is
   * the only failure mode it has.
   */
  async createGuest(userAgent: string): Promise<AuthResult> {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const user = await this.users.create({
          displayName: generateGuestName(),
          isGuest: true,
          avatarId: 'guest',
        });
        return { ...(await this.tokens.issue(user, userAgent)), user: toPublicUser(user) };
      } catch (error) {
        if (!(error instanceof DuplicateKeyError)) throw error;
      }
    }
    // Eight collisions on a four-digit name means the guest namespace is saturated, which is an
    // operational problem, not a user-facing one.
    throw new AuthError('display-name-taken', 'could not allocate a guest name');
  }

  async register(
    input: { email: string; password: string; displayName: string },
    userAgent: string,
  ): Promise<AuthResult> {
    this.assertDisplayName(input.displayName);
    this.assertPassword(input.password, [input.displayName, localPart(input.email)]);

    const email = normaliseEmail(input.email);
    const passwordHash = await hashPassword(input.password);
    let user: UserRecord;
    try {
      user = await this.users.create({
        displayName: input.displayName,
        email,
        passwordHash,
        isGuest: false,
        avatarId: 'default',
      });
    } catch (error) {
      throw toConflict(error);
    }
    return { ...(await this.tokens.issue(user, userAgent)), user: toPublicUser(user) };
  }

  async login(input: { email: string; password: string }, userAgent: string): Promise<AuthResult> {
    const email = normaliseEmail(input.email);
    const user = await this.users.findByEmail(email);

    if (user?.passwordHash == null) {
      // Same work, same message, whether the address exists or the account has no password
      // (a guest that was never upgraded).
      await verifyPassword(await dummyHash!, input.password);
      throw new AuthError('invalid-credentials');
    }
    if (user.status !== 'active') throw new AuthError('account-disabled');
    if (!(await verifyPassword(user.passwordHash, input.password))) {
      throw new AuthError('invalid-credentials');
    }

    // Parameters may have been raised since this hash was written; now is the only moment the
    // plaintext exists to redo it with.
    let current = user;
    if (needsRehash(user.passwordHash)) {
      current = await this.users.update(user.id, {
        passwordHash: await hashPassword(input.password),
      });
    }
    await this.users.touchLastSeen(current.id, new Date());
    return { ...(await this.tokens.issue(current, userAgent)), user: toPublicUser(current) };
  }

  /** Convert the *current* guest into a registered account, keeping the id and all history. */
  async upgrade(
    userId: string,
    input: { email: string; password: string; displayName?: string },
    userAgent: string,
  ): Promise<AuthResult> {
    const user = await this.users.findById(userId);
    if (user === null || user.status !== 'active') throw new AuthError('account-disabled');
    if (!user.isGuest) throw new AuthError('not-a-guest');

    const displayName = input.displayName ?? null;
    if (displayName !== null) this.assertDisplayName(displayName);
    this.assertPassword(input.password, [displayName ?? user.displayName, localPart(input.email)]);

    let upgraded: UserRecord;
    try {
      upgraded = await this.users.update(user.id, {
        email: normaliseEmail(input.email),
        passwordHash: await hashPassword(input.password),
        isGuest: false,
        avatarId: user.avatarId === 'guest' ? 'default' : user.avatarId,
        ...(displayName === null ? {} : { displayName }),
      });
    } catch (error) {
      throw toConflict(error);
    }

    // The guest's outstanding tokens carry `isGuest: true`; they are still *valid*, and a socket
    // holding one would keep claiming to be a guest for up to fifteen minutes. Bumping the version
    // forces every one of them to be re-minted.
    const tokenVersion = await this.users.bumpTokenVersion(upgraded.id);
    await this.tokens.revokeAllForUser(upgraded.id);
    const current = { ...upgraded, tokenVersion };
    return { ...(await this.tokens.issue(current, userAgent)), user: toPublicUser(current) };
  }

  async refresh(refreshToken: string, userAgent: string): Promise<AuthResult> {
    const pair = await this.tokens.rotate(
      refreshToken,
      (userId) => this.users.findById(userId),
      userAgent,
    );
    const claims = await this.tokens.verifyAccess(pair.accessToken);
    const user = claims === null ? null : await this.users.findById(claims.sub);
    if (user === null) throw new AuthError('invalid-credentials');
    await this.users.touchLastSeen(user.id, new Date());
    return { ...pair, user: toPublicUser(user) };
  }

  async logout(refreshToken: string | undefined): Promise<void> {
    if (refreshToken !== undefined) await this.tokens.revoke(refreshToken);
  }

  /**
   * Change a password.
   *
   * `tasks/backlog.md` M3 → *"`tokenVersion` invalidation on password change"*: the bump is what
   * makes the fifteen-minute access tokens already in the wild stop working, and revoking the
   * refresh tokens is what stops them being re-minted. Both, or neither is any use.
   */
  async changePassword(
    userId: string,
    input: { currentPassword: string; newPassword: string },
    userAgent: string,
  ): Promise<AuthResult> {
    const user = await this.users.findById(userId);
    if (user === null || user.status !== 'active') throw new AuthError('account-disabled');
    if (user.passwordHash === null) throw new AuthError('not-a-guest', 'account has no password');
    if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
      throw new AuthError('invalid-credentials');
    }
    this.assertPassword(input.newPassword, [user.displayName, localPart(user.email ?? '')]);

    await this.users.update(user.id, { passwordHash: await hashPassword(input.newPassword) });
    const tokenVersion = await this.users.bumpTokenVersion(user.id);
    await this.tokens.revokeAllForUser(user.id);

    const current = { ...user, tokenVersion };
    return { ...(await this.tokens.issue(current, userAgent)), user: toPublicUser(current) };
  }

  /**
   * Resolve an access token to a live user, for the socket handshake and the HTTP guard.
   *
   * Returns `null` for anything wrong — bad signature, expired, deleted account, or a token
   * minted before the last `tokenVersion` bump. The caller's job is one `UNAUTHENTICATED`.
   */
  async authenticate(accessToken: string): Promise<UserRecord | null> {
    const claims = await this.tokens.verifyAccess(accessToken);
    if (claims === null) return null;
    const user = await this.users.findById(claims.sub);
    if (user === null) return null;
    return TokensService.claimsAreCurrent(claims, user) ? user : null;
  }

  private assertDisplayName(displayName: string): void {
    const check = checkDisplayName(displayName);
    if (!check.ok) {
      throw new AuthError(
        'invalid-display-name',
        `display name ${describeDisplayNameProblems(check.problems)}`,
      );
    }
  }

  private assertPassword(password: string, identifiers: readonly string[]): void {
    const check = checkPassword(
      password,
      identifiers.filter((value) => value.length > 0),
    );
    if (!check.ok) {
      throw new AuthError('weak-password', `password ${describeProblems(check.problems)}`);
    }
  }
}

function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

function localPart(email: string): string {
  return email.split('@')[0] ?? '';
}

function toConflict(error: unknown): Error {
  if (error instanceof DuplicateKeyError) {
    return error.field === 'email'
      ? new AuthError('email-taken', 'that email address is already registered')
      : new AuthError('display-name-taken', 'that display name is taken');
  }
  return error instanceof Error ? error : new Error(String(error));
}
