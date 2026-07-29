import { Global, Module } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';

import { APP_CONFIG } from '../config/app-config.js';
import type { AppConfig } from '../config/app-config.js';
import {
  MongoBotProfilesRepository,
  MongoGameEventsRepository,
  MongoGamesRepository,
  MongoRefreshTokensRepository,
  MongoStatsRepository,
  MongoUsersRepository,
} from './mongo-repositories.js';
import { MongoService } from './mongo.service.js';
import {
  BOT_PROFILES_REPOSITORY,
  GAMES_REPOSITORY,
  GAME_EVENTS_REPOSITORY,
  REFRESH_TOKENS_REPOSITORY,
  STATS_REPOSITORY,
  USERS_REPOSITORY,
} from './repositories.js';

const CONNECTION = getConnectionToken();

/**
 * The connection and the repositories.
 *
 * Also publishes the connection under `@nestjs/mongoose`'s default connection token, so that
 * `MongooseModule.forFeature([...])` works unchanged — without `MongooseModule.forRoot()` taking
 * ownership of connection lifecycle and boot behaviour, which `MongoService` deliberately owns (a
 * database outage makes the instance *unready*, not dead).
 *
 * Repositories are published under symbols rather than under their classes so a test can replace
 * the entire storage layer with `memory-repositories.ts` via `overrideProvider(USERS_REPOSITORY)`.
 * That swap is what lets the auth, table-actor and crash-recovery suites run in milliseconds
 * without a database, against the same services production runs.
 */
@Global()
@Module({
  providers: [
    MongoService,
    {
      provide: CONNECTION,
      useFactory: (mongo: MongoService) => mongo.getConnection(),
      inject: [MongoService],
    },
    {
      provide: USERS_REPOSITORY,
      useFactory: (connection: Connection) => new MongoUsersRepository(connection),
      inject: [CONNECTION],
    },
    {
      provide: REFRESH_TOKENS_REPOSITORY,
      useFactory: (connection: Connection) => new MongoRefreshTokensRepository(connection),
      inject: [CONNECTION],
    },
    {
      provide: GAMES_REPOSITORY,
      useFactory: (connection: Connection, config: AppConfig) =>
        new MongoGamesRepository(connection, {
          // Production is Atlas, a replica set at every tier; a standalone `mongod` there is a
          // misconfiguration, and the game-end write should say so rather than half-apply.
          allowNonTransactionalFinalise: !config.isProduction,
        }),
      inject: [CONNECTION, APP_CONFIG],
    },
    {
      provide: GAME_EVENTS_REPOSITORY,
      useFactory: (connection: Connection) => new MongoGameEventsRepository(connection),
      inject: [CONNECTION],
    },
    {
      provide: STATS_REPOSITORY,
      useFactory: (connection: Connection) => new MongoStatsRepository(connection),
      inject: [CONNECTION],
    },
    {
      provide: BOT_PROFILES_REPOSITORY,
      useFactory: (connection: Connection) => new MongoBotProfilesRepository(connection),
      inject: [CONNECTION],
    },
  ],
  exports: [
    MongoService,
    CONNECTION,
    USERS_REPOSITORY,
    REFRESH_TOKENS_REPOSITORY,
    GAMES_REPOSITORY,
    GAME_EVENTS_REPOSITORY,
    STATS_REPOSITORY,
    BOT_PROFILES_REPOSITORY,
  ],
})
export class MongoModule {}
