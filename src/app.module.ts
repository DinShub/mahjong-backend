import { Module } from '@nestjs/common';

import { ConfigModule } from '@infra/config/config.module.js';
import { LoggingModule } from '@infra/logging/logging.module.js';
import { MongoModule } from '@infra/mongo/mongo.module.js';
import { GameModule } from '@modules/game/game.module.js';
import { HealthModule } from '@modules/health/health.module.js';

@Module({
  imports: [ConfigModule, LoggingModule, MongoModule, HealthModule, GameModule],
})
export class AppModule {}
