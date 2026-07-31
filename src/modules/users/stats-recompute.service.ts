/**
 * The cold half of the stats pipeline.
 *
 * Spec: `docs/09-database.md` → *"Stats pipeline"*:
 *
 * > 2. **Recompute** (cold path): an offline job that rebuilds a user's `playerStats` from scratch
 * >    by aggregating `games.hands[]`. Used for backfills, after a stats bug, and as a nightly
 * >    consistency check on a random sample of users. Divergence between the two is logged as an
 * >    alert.
 * >
 * > Having both is not redundancy for its own sake — incremental counters drift, and without a
 * > recompute path the only fix for a stats bug is to abandon the data.
 *
 * Three entry points, one engine: {@link recomputeUser} writes, {@link checkUser} does not, and
 * {@link runCheck} samples. All three call `recomputeStats()`, which is built out of the same two
 * functions the game-end transaction uses — see the note in `player-stats.ts` about why the check
 * would be worthless if it were not.
 *
 * Like `GuestReaperService` this runs on an interval rather than a cron: `@nestjs/schedule` would
 * be a dependency for one job whose exact minute nobody cares about.
 */

import { Inject, Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { APP_CONFIG } from '@infra/config/app-config.js';
import type { AppConfig } from '@infra/config/app-config.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import { compareStats, recomputeStats } from '@infra/mongo/player-stats.js';
import type { StatsDivergence } from '@infra/mongo/player-stats.js';
import { GAMES_REPOSITORY, STATS_REPOSITORY } from '@infra/mongo/repositories.js';
import type { GamesRepository, StatsRepository } from '@infra/mongo/repositories.js';
import type { GameRecord, PlayerStatsRecord } from '@infra/mongo/records.js';

/** *"a nightly consistency check"*. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How many users one nightly run examines. */
export const CHECK_SAMPLE_SIZE = 50;

/** Games read per round trip while rebuilding one user. */
export const RECOMPUTE_PAGE = 100;

/**
 * A hard stop on how many games one rebuild will read.
 *
 * A user with more games than this is not a reason to hold a connection open indefinitely; the run
 * says so in the log and moves on, because a check that can hang is a check that gets disabled.
 */
export const RECOMPUTE_MAX_GAMES = 10_000;

export interface StatsCheckResult {
  userId: string;
  divergences: StatsDivergence[];
}

@Injectable()
export class StatsRecomputeService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  /** Where the last sample stopped, so consecutive runs walk the collection rather than re-reading its head. */
  private sampleCursor: string | undefined = undefined;

  constructor(
    @Inject(GAMES_REPOSITORY) private readonly games: GamesRepository,
    @Inject(STATS_REPOSITORY) private readonly stats: StatsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: AppLogger,
  ) {}

  onApplicationBootstrap(): void {
    // Not in tests: a suite that boots the app should not start a day-long timer, and every test
    // that cares calls `runCheck()` directly.
    if (this.config.nodeEnv === 'test') return;
    this.timer = setInterval(() => {
      void this.runCheck();
    }, CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Every finished game a user played, newest first. */
  private async finishedGames(userId: string): Promise<GameRecord[]> {
    const games: GameRecord[] = [];
    let cursor: string | undefined = undefined;
    do {
      const page: { games: GameRecord[]; nextCursor: string | null } =
        await this.games.listFinishedForUser(userId, RECOMPUTE_PAGE, cursor);
      games.push(...page.games);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && games.length < RECOMPUTE_MAX_GAMES);

    if (cursor !== undefined) {
      this.logger
        .forContext('StatsRecomputeService')
        .warn({ userId, read: games.length }, 'recompute truncated at the game ceiling');
    }
    return games;
  }

  /** Rebuild and **store**. The backfill path, and the fix after a stats bug. */
  async recomputeUser(userId: string, now = new Date()): Promise<PlayerStatsRecord> {
    const rebuilt = recomputeStats(userId, await this.finishedGames(userId), now);
    await this.stats.replaceStats(rebuilt);
    return rebuilt;
  }

  /** Rebuild and **compare**, writing nothing. The nightly check's unit of work. */
  async checkUser(userId: string, now = new Date()): Promise<StatsCheckResult> {
    const [stored, games] = await Promise.all([
      this.stats.findStats(userId),
      this.finishedGames(userId),
    ]);
    return { userId, divergences: compareStats(stored, recomputeStats(userId, games, now)) };
  }

  /**
   * One nightly run: sample, check, alert.
   *
   * Divergence is logged at `error` because it is the alert — `docs/11-nonfunctional.md` §5 routes
   * errors to the channel someone reads, and a stats pipeline that has silently drifted is exactly
   * the thing this pair of paths exists to notice. Nothing is *repaired* automatically: a rebuild
   * that runs unattended would erase the evidence of whatever caused the drift, and
   * {@link recomputeUser} is one call away for a human who has looked.
   */
  async runCheck(now = new Date()): Promise<StatsCheckResult[]> {
    const userIds = await this.stats.sampleUserIds(CHECK_SAMPLE_SIZE, this.sampleCursor);
    // Wrap around: a shorter page than asked for means the collection ended.
    this.sampleCursor = userIds.length < CHECK_SAMPLE_SIZE ? undefined : userIds.at(-1);

    const results: StatsCheckResult[] = [];
    for (const userId of userIds) {
      const result = await this.checkUser(userId, now);
      results.push(result);
      if (result.divergences.length > 0) {
        this.logger
          .forContext('StatsRecomputeService')
          .error(
            { userId, divergences: result.divergences },
            'playerStats diverges from a recompute',
          );
      }
    }

    const diverged = results.filter((result) => result.divergences.length > 0).length;
    this.logger
      .forContext('StatsRecomputeService')
      .info({ checked: results.length, diverged }, 'stats consistency check complete');
    return results;
  }
}
