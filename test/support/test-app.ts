import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { TestingModuleBuilder } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';

import { AppModule } from '../../src/app.module.js';
import { APP_CONFIG } from '../../src/infra/config/app-config.js';
import type { AppConfig } from '../../src/infra/config/app-config.js';
import type { MemoryStore } from '../../src/infra/mongo/memory-repositories.js';
import {
  MemoryBotProfilesRepository,
  MemoryGameEventsRepository,
  MemoryGamesRepository,
  MemoryRefreshTokensRepository,
  MemoryStatsRepository,
  MemoryUsersRepository,
} from '../../src/infra/mongo/memory-repositories.js';
import {
  BOT_PROFILES_REPOSITORY,
  GAMES_REPOSITORY,
  GAME_EVENTS_REPOSITORY,
  REFRESH_TOKENS_REPOSITORY,
  STATS_REPOSITORY,
  USERS_REPOSITORY,
} from '../../src/infra/mongo/repositories.js';
import { SocketIoAdapter } from '../../src/socket-io.adapter.js';

/**
 * A complete environment. Mongo points at a port nothing listens on: the app must boot anyway
 * (readiness reports `not-ready`), which is the behaviour `/health/ready` is built around. Tests
 * that need storage pass a {@link MemoryStore} and get the repositories swapped instead.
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
  // Bots answer immediately. At the shipped 400–1200 ms (`docs/10-bots.md` §3) a tonpuusen against
  // three of them runs for about 200 seconds, so an e2e that plays one spends nearly all of its
  // time inside `setTimeout` and outlives any budget a reader would think reasonable. Here rather
  // than in the one test that plays bots today, so the next one does not have to rediscover it.
  BOT_PACING: 'instant',
};

export function applyTestEnv(): void {
  Object.assign(process.env, TEST_ENV);
}

export interface TestAppOptions {
  /**
   * Back the repositories with a `MemoryStore` instead of Mongo.
   *
   * Passing the *same* store to two applications is how the crash-recovery E2E works: the first
   * one writes its log, is dropped without a graceful shutdown, and the second finds that log
   * exactly where a restarted process would find it in Atlas.
   */
  store?: MemoryStore;
  /** Overrides applied on top of {@link TEST_ENV} — shorter clocks, mostly. */
  env?: Record<string, string>;
}

/** Swap every repository for its in-memory twin, over one shared store. */
export function useMemoryStore(
  builder: TestingModuleBuilder,
  store: MemoryStore,
): TestingModuleBuilder {
  return builder
    .overrideProvider(USERS_REPOSITORY)
    .useValue(new MemoryUsersRepository(store))
    .overrideProvider(REFRESH_TOKENS_REPOSITORY)
    .useValue(new MemoryRefreshTokensRepository(store))
    .overrideProvider(GAMES_REPOSITORY)
    .useValue(new MemoryGamesRepository(store))
    .overrideProvider(GAME_EVENTS_REPOSITORY)
    .useValue(new MemoryGameEventsRepository(store))
    .overrideProvider(STATS_REPOSITORY)
    .useValue(new MemoryStatsRepository(store))
    .overrideProvider(BOT_PROFILES_REPOSITORY)
    .useValue(new MemoryBotProfilesRepository(store));
}

export async function createTestApp(options: TestAppOptions = {}): Promise<NestFastifyApplication> {
  applyTestEnv();
  Object.assign(process.env, options.env ?? {});

  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (options.store !== undefined) builder = useMemoryStore(builder, options.store);

  const moduleRef = await builder.compile();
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
