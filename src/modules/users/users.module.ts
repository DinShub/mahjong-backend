import { Module } from '@nestjs/common';

import { GuestReaperService } from './guest-reaper.service.js';

/**
 * `docs/06-backend.md` §2 gives `users` a REST surface (`GET /users/me`, profiles, history); those
 * belong to M5, which is where `tasks/backlog.md` puts the stats they return. What M3 needs from
 * this module is the scheduled job that keeps the collection from filling up with abandoned
 * guests.
 */
@Module({
  providers: [GuestReaperService],
  exports: [GuestReaperService],
})
export class UsersModule {}
