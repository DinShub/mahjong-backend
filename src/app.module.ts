import { Module } from '@nestjs/common';

import { ConfigModule } from '@infra/config/config.module.js';
import { LoggingModule } from '@infra/logging/logging.module.js';
import { MongoModule } from '@infra/mongo/mongo.module.js';
import { AuthModule } from '@modules/auth/auth.module.js';
import { GameModule } from '@modules/game/game.module.js';
import { HealthModule } from '@modules/health/health.module.js';
import { MatchmakingModule } from '@modules/matchmaking/matchmaking.module.js';
import { StatsModule } from '@modules/stats/stats.module.js';
import { TablesModule } from '@modules/tables/tables.module.js';
import { UsersModule } from '@modules/users/users.module.js';

@Module({
  imports: [
    ConfigModule,
    LoggingModule,
    MongoModule,
    HealthModule,
    AuthModule,
    UsersModule,
    TablesModule,
    MatchmakingModule,
    GameModule,
    StatsModule,
  ],
})
export class AppModule {}
