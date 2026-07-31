import { Module } from '@nestjs/common';

import { AuthModule } from '@modules/auth/auth.module.js';

import { StatsController } from './stats.controller.js';
import { StatsService } from './stats.service.js';

/**
 * `docs/06-backend.md` §2 splits these across `users`, `replays` and `stats`. They are one module
 * here because they are one thing: three read projections of the same two collections, sharing a
 * service and an error mapping. Splitting them would put `GameSummary` in one module and
 * `ReplayLog` in another with the same repository injected into both.
 *
 * `AuthModule` is imported for `JwtAuthGuard`, which `/stats/me` needs and nothing else here does.
 */
@Module({
  imports: [AuthModule],
  controllers: [StatsController],
  providers: [StatsService],
  exports: [StatsService],
})
export class StatsModule {}
