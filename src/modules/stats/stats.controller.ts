/**
 * `GET /stats/me`, `GET /users/:id/profile`, `GET /users/:id/games`, `GET /replays/:gameId`.
 *
 * Spec: `docs/06-backend.md` §2 — the `users`, `replays` and `stats` module lists.
 *
 * **On authentication.** `/stats/me` needs a bearer token because `me` has no other meaning. The
 * rest are public reads, which is what `docs/06-backend.md` calls them (*"public profile + aggregate
 * stats"*) and what a shareable replay link requires. The one thing that is *not* public is a live
 * game's log, and that is enforced on `status`, not on identity — see `StatsService.replay`.
 *
 * Every failure becomes a stable `StatsErrorCode` from `contracts/stats.ts`; the HTTP status is a
 * hint and the code is the contract, the same rule `auth.controller.ts` follows.
 */

import {
  BadRequestException,
  Controller,
  UnauthorizedException,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import { gameHistoryQuerySchema } from '@contracts/schemas.js';
import { GAME_HISTORY_PAGE_SIZE, ME } from '@contracts/stats.js';
import type { GameHistoryPage, ReplayLog, StatsErrorCode, UserProfile } from '@contracts/stats.js';
import { JwtAuthGuard, OptionalJwtAuthGuard } from '@modules/auth/jwt-auth.guard.js';
import type { AuthenticatedRequest } from '@modules/auth/jwt-auth.guard.js';

import { StatsError, StatsService } from './stats.service.js';

const OBJECT_ID = /^[0-9a-f]{24}$/;

const FAILURE_CODES: Record<StatsError['failure'], StatsErrorCode> = {
  'not-found': 'NOT_FOUND',
  'game-not-finished': 'GAME_NOT_FINISHED',
};

function toHttp(error: unknown): Error {
  if (!(error instanceof StatsError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const body = { code: FAILURE_CODES[error.failure], message: error.message };
  switch (error.failure) {
    case 'not-found':
      return new NotFoundException(body);
    case 'game-not-finished':
      // 403, not 404: the game exists and the caller may well be playing in it. Pretending it is
      // missing would have a client retry a game that will become available the moment it ends.
      return new ForbiddenException({
        ...body,
        message: 'replays are served for finished games only',
      });
  }
}

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toHttp(error);
  }
}

@Controller()
export class StatsController {
  constructor(private readonly stats: StatsService) {}

  /**
   * Resolve the `:id` path segment, which may be the literal `me`.
   *
   * `me` without a token is a 401 rather than a 404: the id is well-formed, the caller simply has
   * not said who they are. Reaching that branch needs `OptionalJwtAuthGuard` on the route —
   * without it `request.user` is undefined even for a caller who sent a perfectly good token, and
   * every `/users/me/...` request fails. That is exactly what shipped, because the only tests that
   * exercised these paths went through the frontend's mock server, which answers any `:id`.
   */
  private resolveUserId(id: string, request: AuthenticatedRequest): string {
    if (id === ME) {
      const user = request.user;
      if (user === undefined) {
        throw new UnauthorizedException({
          code: 'UNAUTHENTICATED',
          message: 'me requires a token',
        });
      }
      return user.id;
    }
    if (!OBJECT_ID.test(id)) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'no such user' });
    }
    return id;
  }

  @Get('stats/me')
  @UseGuards(JwtAuthGuard)
  me(@Req() request: AuthenticatedRequest): Promise<UserProfile> {
    return run(() => this.stats.meProfile(request.user!));
  }

  @Get('users/:id/profile')
  @UseGuards(OptionalJwtAuthGuard)
  profile(@Param('id') id: string, @Req() request: AuthenticatedRequest): Promise<UserProfile> {
    return run(() => this.stats.profile(this.resolveUserId(id, request)));
  }

  /**
   * `?cursor=` is the previous page's last game id and `?limit=` is bounded by the schema, so a
   * caller cannot ask for the whole collection in one request.
   */
  @Get('users/:id/games')
  @UseGuards(OptionalJwtAuthGuard)
  games(
    @Param('id') id: string,
    @Query() query: unknown,
    @Req() request: AuthenticatedRequest,
  ): Promise<GameHistoryPage> {
    const parsed = gameHistoryQuerySchema.safeParse(query ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'BAD_REQUEST',
        message: 'invalid pagination',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }
    const userId = this.resolveUserId(id, request);
    return run(() =>
      this.stats.history(userId, parsed.data.limit ?? GAME_HISTORY_PAGE_SIZE, parsed.data.cursor),
    );
  }

  @Get('replays/:gameId')
  replay(@Param('gameId') gameId: string): Promise<ReplayLog> {
    if (!OBJECT_ID.test(gameId)) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'no such game' });
    }
    return run(() => this.stats.replay(gameId));
  }

  /**
   * *"the same as a `.json` attachment"* — the same body, a different `Content-Disposition`.
   *
   * `passthrough` so Nest still serialises the return value; the reply is only borrowed to name the
   * file after the game, which a static `@Header` could not do.
   */
  @Get('replays/:gameId/download')
  async download(
    @Param('gameId') gameId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ReplayLog> {
    const log = await this.replay(gameId);
    reply.header('Content-Disposition', `attachment; filename="replay-${log.gameId}.json"`);
    return log;
  }
}
