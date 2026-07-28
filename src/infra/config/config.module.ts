import { Global, Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule } from '@nestjs/config';

import { APP_CONFIG, loadConfig } from './app-config.js';

/**
 * `@nestjs/config` is used for `.env` loading only; validation and shaping are ours (zod).
 * Boot fails here — loudly, with every problem listed — rather than on the first request.
 */
@Global()
@Module({
  imports: [
    NestConfigModule.forRoot({
      cache: true,
      ignoreEnvFile: process.env['NODE_ENV'] === 'production',
      envFilePath: ['.env'],
    }),
  ],
  providers: [
    {
      provide: APP_CONFIG,
      useFactory: () => loadConfig(process.env),
    },
  ],
  exports: [APP_CONFIG],
})
export class ConfigModule {}
