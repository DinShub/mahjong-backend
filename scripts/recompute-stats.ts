/**
 * The stats recompute, as an operator command.
 *
 * `docs/09-database.md` → *"Stats pipeline"*, path 2: *"Used for backfills, after a stats bug, and
 * as a nightly consistency check on a random sample of users."* The nightly half runs inside the
 * application (`StatsRecomputeService`); this is the other two, which are things a human does
 * deliberately after having looked at something.
 *
 * ```
 * npm run stats:check                     # sample users, report divergence, write nothing
 * npm run stats:check -- --all            # every user with a stats row
 * npm run stats:recompute -- <userId>     # rebuild and store one user
 * npm run stats:recompute -- --all        # rebuild and store everyone  (say --yes to mean it)
 * ```
 *
 * `--check` writes nothing and exits 1 when anything diverged, so it can gate a deploy. Repairing
 * is never the default: a rebuild erases the evidence of whatever caused the drift, and the whole
 * value of having two paths is being able to look at the difference before removing it.
 */

import mongoose from 'mongoose';

import { loadConfig } from '../src/infra/config/app-config.js';
import { AppLogger } from '../src/infra/logging/logger.service.js';
import {
  MongoGamesRepository,
  MongoStatsRepository,
} from '../src/infra/mongo/mongo-repositories.js';
import { StatsRecomputeService } from '../src/modules/users/stats-recompute.service.js';
import type { StatsCheckResult } from '../src/modules/users/stats-recompute.service.js';

const PAGE = 200;

function parseArgs(argv: readonly string[]): {
  write: boolean;
  all: boolean;
  yes: boolean;
  userIds: string[];
} {
  return {
    write: argv.includes('--write'),
    all: argv.includes('--all'),
    yes: argv.includes('--yes'),
    userIds: argv.filter((arg) => /^[0-9a-f]{24}$/.test(arg)),
  };
}

function report(result: StatsCheckResult): boolean {
  if (result.divergences.length === 0) return false;
  console.log(`  ! ${result.userId}`);
  for (const divergence of result.divergences) {
    console.log(
      `      ${divergence.field}: stored ${String(divergence.stored)} vs recomputed ${String(
        divergence.recomputed,
      )}`,
    );
  }
  return true;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(process.env);
  const connection = mongoose.createConnection();
  await connection.openUri(config.mongo.uri, {
    dbName: config.mongo.dbName,
    serverSelectionTimeoutMS: 10_000,
  });

  const service = new StatsRecomputeService(
    new MongoGamesRepository(connection, {
      allowNonTransactionalFinalise: config.nodeEnv !== 'production',
    }),
    new MongoStatsRepository(connection),
    config,
    new AppLogger(config),
  );
  const stats = new MongoStatsRepository(connection);

  // The target set: explicit ids, or every user with a stats row, walked in pages.
  async function* targets(): AsyncGenerator<string> {
    if (args.userIds.length > 0) {
      yield* args.userIds;
      return;
    }
    let cursor: string | undefined = undefined;
    for (;;) {
      const page: string[] = await stats.sampleUserIds(PAGE, cursor);
      if (page.length === 0) return;
      yield* page;
      if (page.length < PAGE) return;
      cursor = page.at(-1);
    }
  }

  if (args.write && args.all && !args.yes) {
    console.log('refusing to rebuild every user without --yes');
    await connection.close();
    process.exitCode = 1;
    return;
  }
  if (!args.write && args.userIds.length === 0 && !args.all) {
    console.log('nothing selected: pass a userId, or --all');
    await connection.close();
    process.exitCode = 1;
    return;
  }

  let checked = 0;
  let diverged = 0;
  for await (const userId of targets()) {
    checked += 1;
    if (args.write) {
      const rebuilt = await service.recomputeUser(userId);
      console.log(
        `  rebuilt ${userId}: ${String(rebuilt.games)} games, ${String(rebuilt.hands)} hands`,
      );
      continue;
    }
    if (report(await service.checkUser(userId))) diverged += 1;
  }

  console.log(
    args.write
      ? `done — rebuilt ${String(checked)} users`
      : `done — checked ${String(checked)}, diverged ${String(diverged)}`,
  );
  await connection.close();
  if (!args.write && diverged > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
