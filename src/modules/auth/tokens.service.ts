/**
 * Access tokens, refresh tokens, and the rotation family.
 *
 * Spec: `docs/06-backend.md` §2 (`auth`); `docs/09-database.md` → `refreshTokens`.
 *
 * *"Access JWT: 15 min, `{ sub, isGuest, v }` where `v` is a token version bumped on password
 * change to invalidate outstanding tokens. Refresh token: 60 days, stored hashed in
 * `refreshTokens`."*
 *
 * **Why the refresh token is also a JWT.** The doc only requires an opaque string stored as a
 * sha256. Signing it as well costs one HMAC and buys a cheap rejection: a token that is expired,
 * tampered with, or from another deployment fails verification without a database round-trip, and
 * `/auth/refresh` is exactly the endpoint someone points a script at. What the stored hash provides
 * — revocation, and reuse detection across a family — a signature cannot, so both are kept.
 *
 * **Reuse detection.** Rotation means a refresh token is single-use: presenting one that has
 * already been rotated is either a race or a stolen token being replayed, and the two are
 * indistinguishable from here. `docs/09-database.md` chooses the safe reading — *"reuse of a
 * rotated token revokes the family"* — so a thief and the victim are logged out together and the
 * victim finds out.
 */

import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes } from 'node:crypto';

import { APP_CONFIG } from '@infra/config/app-config.js';
import type { AppConfig } from '@infra/config/app-config.js';
import { Inject } from '@nestjs/common';
import { newObjectId } from '@infra/mongo/object-id.js';
import { REFRESH_TOKENS_REPOSITORY } from '@infra/mongo/repositories.js';
import type { RefreshTokensRepository } from '@infra/mongo/repositories.js';
import type { UserRecord } from '@infra/mongo/records.js';

/** The access token's claims. Kept minimal — anything else is a stale copy of the database. */
export interface AccessClaims {
  /** User id, hex. */
  sub: string;
  isGuest: boolean;
  /** `tokenVersion`; a mismatch means the token was invalidated. */
  v: number;
}

interface RefreshClaims {
  sub: string;
  /** Rotation family. */
  fam: string;
  /** Unique per token, so two tokens issued in the same second differ. */
  jti: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  /** Seconds until the access token expires — the client refreshes ahead of it. */
  expiresIn: number;
}

/** Why a refresh attempt failed. The controller maps every one of them to the same 401. */
export type RefreshFailure =
  'malformed' | 'unknown' | 'expired' | 'revoked' | 'reused' | 'user-gone';

export class RefreshError extends Error {
  constructor(readonly failure: RefreshFailure) {
    super(`refresh rejected: ${failure}`);
    this.name = 'RefreshError';
  }
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class TokensService {
  constructor(
    private readonly jwt: JwtService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(REFRESH_TOKENS_REPOSITORY) private readonly refreshTokens: RefreshTokensRepository,
  ) {}

  /** A fresh pair, opening a new rotation family. Used by guest, register and login. */
  async issue(user: UserRecord, userAgent: string): Promise<TokenPair> {
    return this.issueInFamily(user, newObjectId(), userAgent);
  }

  /**
   * Rotate a refresh token.
   *
   * The order matters: signature first (no I/O for garbage), then the stored row, then the
   * revocation check — because a *revoked* row is the interesting case and it must not be masked
   * by an expiry check that would also have rejected it.
   */
  async rotate(
    refreshToken: string,
    lookupUser: (userId: string) => Promise<UserRecord | null>,
    userAgent: string,
  ): Promise<TokenPair> {
    let claims: RefreshClaims;
    try {
      claims = await this.jwt.verifyAsync<RefreshClaims>(refreshToken, {
        secret: this.config.jwt.refreshSecret,
      });
    } catch {
      throw new RefreshError('malformed');
    }

    const stored = await this.refreshTokens.findByHash(sha256(refreshToken));
    if (stored === null) throw new RefreshError('unknown');

    if (stored.revokedAt !== null) {
      // Already rotated. Either a replay or a thief; revoke the family and make both parties
      // log in again.
      await this.refreshTokens.revokeFamily(stored.familyId, new Date());
      throw new RefreshError('reused');
    }
    if (stored.expiresAt.getTime() <= Date.now()) throw new RefreshError('expired');

    const user = await lookupUser(stored.userId);
    if (user === null || user.status !== 'active') throw new RefreshError('user-gone');

    await this.refreshTokens.revoke(stored.id, new Date());
    return this.issueInFamily(user, claims.fam, userAgent);
  }

  /** Log out one session. Idempotent: an unknown or already-revoked token is not an error. */
  async revoke(refreshToken: string): Promise<void> {
    const stored = await this.refreshTokens.findByHash(sha256(refreshToken));
    if (stored !== null) await this.refreshTokens.revoke(stored.id, new Date());
  }

  /** Log out everywhere. Called on password change alongside the `tokenVersion` bump. */
  async revokeAllForUser(userId: string): Promise<number> {
    return this.refreshTokens.revokeAllForUser(userId, new Date());
  }

  /**
   * Verify an access token and return its claims, or `null`.
   *
   * The `tokenVersion` check is the caller's, not this method's: it needs the user row, and the
   * socket handshake loads it anyway. {@link claimsAreCurrent} is the check.
   */
  async verifyAccess(token: string): Promise<AccessClaims | null> {
    try {
      return await this.jwt.verifyAsync<AccessClaims>(token, {
        secret: this.config.jwt.accessSecret,
      });
    } catch {
      return null;
    }
  }

  /** Whether a verified token still matches the account it was issued for. */
  static claimsAreCurrent(claims: AccessClaims, user: UserRecord): boolean {
    return user.status === 'active' && claims.v === user.tokenVersion;
  }

  private async issueInFamily(
    user: UserRecord,
    familyId: string,
    userAgent: string,
  ): Promise<TokenPair> {
    const expiresIn = this.config.jwt.accessTtlSeconds;
    const accessToken = await this.jwt.signAsync(
      { sub: user.id, isGuest: user.isGuest, v: user.tokenVersion } satisfies AccessClaims,
      { secret: this.config.jwt.accessSecret, expiresIn },
    );

    const expiresAt = new Date(Date.now() + this.config.jwt.refreshTtlDays * 86_400_000);
    const refreshToken = await this.jwt.signAsync(
      {
        sub: user.id,
        fam: familyId,
        // Random rather than sequential: a jti is visible to the holder, and a guessable one
        // makes the family enumerable.
        jti: randomBytes(16).toString('base64url'),
      } satisfies RefreshClaims,
      {
        secret: this.config.jwt.refreshSecret,
        // Seconds, not `'60d'`: jsonwebtoken's string form is typed as a literal union that a
        // computed template cannot satisfy, and the number is unambiguous anyway.
        expiresIn: this.config.jwt.refreshTtlDays * 86_400,
      },
    );

    await this.refreshTokens.create({
      userId: user.id,
      tokenHash: sha256(refreshToken),
      familyId,
      expiresAt,
      userAgent: userAgent.slice(0, 256),
    });

    return { accessToken, refreshToken, expiresIn };
  }
}
