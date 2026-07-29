/**
 * `POST /auth/*`.
 *
 * Spec: `docs/06-backend.md` §2 (`auth`), route by route.
 *
 * Every body is validated by the zod schema from `contracts/schemas.ts` — the same object the
 * frontend validates with — before a service sees it. Every failure becomes one of the stable
 * `AuthErrorCode`s of `contracts/auth.ts`; the HTTP status is a hint, the code is the contract.
 *
 * `/auth/password` is not in the doc's list. It is here because `tasks/backlog.md` M3 requires
 * *"`tokenVersion` invalidation on password change"*, and there was no endpoint at which a password
 * could change.
 */

import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';

import type { AuthErrorCode, AuthResponse } from '@contracts/auth.js';
import {
  changePasswordRequestSchema,
  loginRequestSchema,
  logoutRequestSchema,
  refreshRequestSchema,
  registerRequestSchema,
  upgradeRequestSchema,
} from '@contracts/schemas.js';
import { ZodBody } from '@infra/http/zod-validation.pipe.js';

import { AuthError, AuthService } from './auth.service.js';
import type { AuthResult, AuthFailure } from './auth.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import type { AuthenticatedRequest } from './jwt-auth.guard.js';
import { RefreshError } from './tokens.service.js';

const FAILURE_CODES: Record<AuthFailure, AuthErrorCode> = {
  'invalid-credentials': 'INVALID_CREDENTIALS',
  'display-name-taken': 'DISPLAY_NAME_TAKEN',
  'email-taken': 'EMAIL_TAKEN',
  'weak-password': 'WEAK_PASSWORD',
  'invalid-display-name': 'INVALID_DISPLAY_NAME',
  'not-a-guest': 'NOT_A_GUEST',
  'account-disabled': 'ACCOUNT_DISABLED',
};

/**
 * Map a domain failure to HTTP.
 *
 * A refresh failure is deliberately flattened: `docs/09-database.md` distinguishes an unknown token
 * from a reused one internally — the second revokes a family — but telling a caller which it was
 * turns the endpoint into an oracle for whether a stolen token is still live.
 */
function toHttp(error: unknown): Error {
  if (error instanceof RefreshError) {
    return new UnauthorizedException({ code: 'INVALID_CREDENTIALS', message: 'refresh rejected' });
  }
  if (!(error instanceof AuthError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const body = { code: FAILURE_CODES[error.failure], message: error.message };
  switch (error.failure) {
    case 'display-name-taken':
    case 'email-taken':
      return new ConflictException(body);
    case 'weak-password':
    case 'invalid-display-name':
      return new BadRequestException(body);
    case 'not-a-guest':
      return new ForbiddenException(body);
    case 'invalid-credentials':
    case 'account-disabled':
      return new UnauthorizedException(body);
  }
}

async function run(work: () => Promise<AuthResult>): Promise<AuthResponse> {
  try {
    return await work();
  } catch (error) {
    throw toHttp(error);
  }
}

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  /**
   * A playable identity with no form to fill in — `docs/00-overview.md`'s first-run promise.
   * Takes no body at all, which is also why it needs the rate limiting a reverse proxy applies.
   */
  @Post('guest')
  @HttpCode(201)
  guest(@Headers('user-agent') userAgent?: string): Promise<AuthResponse> {
    return run(() => this.auth.createGuest(userAgent ?? ''));
  }

  @Post('register')
  @HttpCode(201)
  register(
    @Body(new ZodBody(registerRequestSchema))
    body: { email: string; password: string; displayName: string },
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthResponse> {
    return run(() => this.auth.register(body, userAgent ?? ''));
  }

  @Post('login')
  @HttpCode(200)
  login(
    @Body(new ZodBody(loginRequestSchema)) body: { email: string; password: string },
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthResponse> {
    return run(() => this.auth.login(body, userAgent ?? ''));
  }

  /** Rotating: the token presented here is dead by the time the response is written. */
  @Post('refresh')
  @HttpCode(200)
  refresh(
    @Body(new ZodBody(refreshRequestSchema)) body: { refreshToken: string },
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthResponse> {
    return run(() => this.auth.refresh(body.refreshToken, userAgent ?? ''));
  }

  /** Upgrades the *caller*: which guest is being converted comes from the bearer token, never the body. */
  @Post('upgrade')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  upgrade(
    @Req() request: AuthenticatedRequest,
    @Body(new ZodBody(upgradeRequestSchema))
    body: { email: string; password: string; displayName?: string },
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthResponse> {
    return run(() => this.auth.upgrade(request.user!.id, body, userAgent ?? ''));
  }

  /**
   * Always 204, even for an unknown token: a client that has lost track of its session must still
   * be able to reach a logged-out state, and a 4xx here just leaves it stuck.
   */
  @Post('logout')
  @HttpCode(204)
  async logout(
    @Body(new ZodBody(logoutRequestSchema)) body: { refreshToken?: string },
  ): Promise<void> {
    await this.auth.logout(body.refreshToken);
  }

  @Post('password')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  changePassword(
    @Req() request: AuthenticatedRequest,
    @Body(new ZodBody(changePasswordRequestSchema))
    body: { currentPassword: string; newPassword: string },
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthResponse> {
    return run(() => this.auth.changePassword(request.user!.id, body, userAgent ?? ''));
  }
}
