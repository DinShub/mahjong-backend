import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { AppModule } from './app.module.js';
import { APP_CONFIG } from './infra/config/app-config.js';
import type { AppConfig } from './infra/config/app-config.js';
import { EnvValidationError } from './infra/config/env.schema.js';
import { AppLogger } from './infra/logging/logger.service.js';
import { SocketIoAdapter } from './socket-io.adapter.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ trustProxy: true }),
    // abortOnError: false so a bad `.env` surfaces as the message below instead of Nest aborting.
    { bufferLogs: true, abortOnError: false },
  );

  const config = app.get<AppConfig>(APP_CONFIG);
  app.useLogger(app.get(AppLogger));
  app.enableCors({ origin: [...config.cors.origins], credentials: true });
  app.useWebSocketAdapter(new SocketIoAdapter(app, config));
  app.enableShutdownHooks();

  await app.listen(config.port, '0.0.0.0');

  app
    .get(AppLogger)
    .pino.info({ port: config.port, env: config.nodeEnv }, 'mahjong backend listening');
}

try {
  await bootstrap();
} catch (error) {
  if (error instanceof EnvValidationError) {
    process.stderr.write(`\n${error.message}\n\nSee .env.example for the full list.\n\n`);
  } else {
    process.stderr.write(
      `\nFailed to start: ${error instanceof Error ? error.stack : String(error)}\n\n`,
    );
  }
  process.exitCode = 1;
}
