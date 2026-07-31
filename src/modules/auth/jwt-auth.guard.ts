/**
 * Bearer-token authentication for the HTTP surface, and the handshake check for sockets.
 *
 * Spec: `docs/06-backend.md` §2 — *"Socket auth reuses the same JWT via a `WsJwtGuard`."*
 *
 * Both guards resolve a token the same way, through {@link AuthService.authenticate}: signature,
 * then the live user row, then `tokenVersion`. Doing it in one place is what makes "changing a
 * password logs every session out" true of sockets as well as requests — a guard that only checked
 * the signature would leave a websocket authenticated for the full fifteen minutes.
 */

import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Socket } from 'socket.io';

import type { UserRecord } from '@infra/mongo/records.js';

import { AuthService } from './auth.service.js';

/** What a guard attaches. `request.user` / `socket.data.user` are the only ways to read it. */
export interface AuthenticatedActor {
  user: UserRecord;
}

export type AuthenticatedRequest = FastifyRequest & Partial<AuthenticatedActor>;

/** `Authorization: Bearer <jwt>`, or nothing. */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || token === undefined || token.length === 0) return null;
  return token;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = bearerToken(request.headers.authorization);
    if (token === null) throw new UnauthorizedException({ code: 'UNAUTHENTICATED' });

    const user = await this.auth.authenticate(token);
    if (user === null) throw new UnauthorizedException({ code: 'UNAUTHENTICATED' });

    request.user = user;
    return true;
  }
}

/**
 * Same resolution, but a missing or bad token is not an error.
 *
 * For the reads that are public but personalisable: `docs/06-backend.md` §2 makes a profile and a
 * game history public, and `contracts/stats.ts` lets `:id` be the literal `me`. Those two together
 * need a request that *may* carry a token — {@link JwtAuthGuard} would reject the anonymous caller
 * the route is meant to serve, and no guard at all leaves `request.user` undefined even when a
 * perfectly good token was sent, which is what broke `/users/me/profile`.
 *
 * It never throws: an expired token on a public route means "anonymous", not 401. A route that
 * genuinely requires identity says so with `JwtAuthGuard` instead.
 */
@Injectable()
export class OptionalJwtAuthGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = bearerToken(request.headers.authorization);
    if (token === null) return true;
    try {
      const user = await this.auth.authenticate(token);
      if (user !== null) request.user = user;
    } catch {
      // A token that cannot be resolved is the same as no token here.
    }
    return true;
  }
}

/**
 * The socket half.
 *
 * The gateway calls {@link authenticateHandshake} from `handleConnection`, because Nest guards do
 * not run there — a connection is not a message — and rejecting *before* the socket joins any room
 * is the whole point (`docs/05-realtime-protocol.md` §1: *"Rejected connections are closed with a
 * reason code before joining any room."*).
 *
 * As a `CanActivate` it guards message handlers, where it only has to confirm the handshake
 * already resolved: a socket with no `data.user` never got past `handleConnection`.
 */
@Injectable()
export class WsJwtGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  /** Resolve the handshake's token to a user, or `null`. Never throws. */
  async authenticateHandshake(token: string | undefined): Promise<UserRecord | null> {
    if (token === undefined || token.length === 0) return null;
    return this.auth.authenticate(token);
  }

  canActivate(context: ExecutionContext): boolean {
    const socket = context.switchToWs().getClient<Socket>();
    const data = socket.data as Partial<AuthenticatedActor>;
    return data.user !== undefined;
  }
}
