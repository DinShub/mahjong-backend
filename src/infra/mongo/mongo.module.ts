import { Global, Module } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';

import { MongoService } from './mongo.service.js';

/**
 * Also publishes the connection under `@nestjs/mongoose`'s default connection token, so that
 * `MongooseModule.forFeature([...])` works unchanged when the schemas land in M3 — without
 * `MongooseModule.forRoot()` taking ownership of connection lifecycle and boot behaviour.
 */
@Global()
@Module({
  providers: [
    MongoService,
    {
      provide: getConnectionToken(),
      useFactory: (mongo: MongoService) => mongo.getConnection(),
      inject: [MongoService],
    },
  ],
  exports: [MongoService, getConnectionToken()],
})
export class MongoModule {}
