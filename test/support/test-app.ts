import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';

import { AppModule } from '../../src/app.module.js';
import { APP_CONFIG } from '../../src/infra/config/app-config.js';
import type { AppConfig } from '../../src/infra/config/app-config.js';
import { SocketIoAdapter } from '../../src/socket-io.adapter.js';

/**
 * A complete environment. Mongo points at a port nothing listens on: the app must boot anyway
 * (readiness reports `not-ready`), which is the behaviour `/health/ready` is built around.
 */
export const TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  // Unused: `listen()` below binds an ephemeral port explicitly.
  PORT: '3000',
  MONGODB_URI: 'mongodb://127.0.0.1:1/mahjong-test',
  MONGODB_DB: 'mahjong_test',
  JWT_ACCESS_SECRET: 'test-access-secret-test-access-secret',
  JWT_REFRESH_SECRET: 'test-refresh-secret-test-refresh-secret',
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
  LOG_LEVEL: 'silent',
  LOG_PRETTY: 'false',
};

export function applyTestEnv(): void {
  Object.assign(process.env, TEST_ENV);
}

export async function createTestApp(): Promise<NestFastifyApplication> {
  applyTestEnv();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.useWebSocketAdapter(new SocketIoAdapter(app, app.get<AppConfig>(APP_CONFIG)));
  return app;
}

/** Boot on an ephemeral loopback port and return the base URL. */
export async function listen(app: NestFastifyApplication): Promise<string> {
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}
