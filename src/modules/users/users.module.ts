import { Module } from '@nestjs/common';

import { GuestReaperService } from './guest-reaper.service.js';
import { StatsRecomputeService } from './stats-recompute.service.js';

/**
 * `docs/06-backend.md` §2 gives `users` a REST surface (profiles, history). It arrived with M5 and
 * lives in `StatsModule`, which owns the projections those routes return — putting them here would
 * have split one service across two modules to satisfy a folder name.
 *
 * What stays here is the scheduled work: the guest reaper, and M5's nightly stats consistency
 * check. Neither has a route, and both run on the same interval-not-cron reasoning.
 */
@Module({
  providers: [GuestReaperService, StatsRecomputeService],
  exports: [GuestReaperService, StatsRecomputeService],
})
export class UsersModule {}
