/**
 * The guest reaper.
 *
 * Spec: `docs/09-database.md` → *"Guest reaping: guests with `lastSeenAt` older than 180 days and
 * fewer than 3 games are deleted by a scheduled job (their games are retained with the player
 * denormalized — see `games.players[].displayName`)."*
 *
 * Two decisions worth stating.
 *
 * **A guest with games is anonymised, not deleted.** The doc's rule deletes guests with fewer than
 * three games, and says nothing about the rest — but a guest who played five games and never came
 * back is still a row holding no personal data beyond a generated name, and deleting it would
 * orphan `games.players[].userId` for four other people's history. The reaper leaves them alone;
 * `users.anonymise()` exists for the GDPR path, which is a request, not a schedule.
 *
 * **It runs on an interval, not a cron.** `@nestjs/schedule` would be a dependency for one job
 * whose exact minute nobody cares about, and an interval that starts one period after boot is also
 * one that never fires during a deploy loop.
 */

import { Inject, Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { APP_CONFIG } from '@infra/config/app-config.js';
import type { AppConfig } from '@infra/config/app-config.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import { USERS_REPOSITORY } from '@infra/mongo/repositories.js';
import type { UsersRepository } from '@infra/mongo/repositories.js';

export const GUEST_INACTIVITY_DAYS = 180;
export const GUEST_MIN_GAMES = 3;
/** Once a day is plenty for a 180-day threshold. */
export const REAP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Bounded per run so one sweep cannot hold the connection pool for a minute. */
export const REAP_BATCH = 500;

@Injectable()
export class GuestReaperService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: AppLogger,
  ) {}

  onApplicationBootstrap(): void {
    // Not in tests: a suite that boots the app should not start a day-long timer, and every test
    // that cares calls `reapOnce()` directly.
    if (this.config.nodeEnv === 'test') return;
    this.timer = setInterval(() => {
      void this.reapOnce();
    }, REAP_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One sweep. Returns how many guests were removed. */
  async reapOnce(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - GUEST_INACTIVITY_DAYS * 86_400_000);
    const stale = await this.users.findReapableGuests(before, GUEST_MIN_GAMES, REAP_BATCH);

    let deleted = 0;
    for (const guest of stale) {
      if (await this.users.deleteById(guest.id)) deleted += 1;
    }
    if (deleted > 0) {
      this.logger
        .forContext('GuestReaperService')
        .info({ deleted, before: before.toISOString() }, 'reaped inactive guests');
    }
    return deleted;
  }
}
