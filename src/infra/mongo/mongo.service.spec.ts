import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../config/app-config.js';
import { AppLogger } from '../logging/logger.service.js';
import { MongoService } from './mongo.service.js';

const config = loadConfig({
  MONGODB_URI: 'mongodb://127.0.0.1:1/mahjong-unreachable',
  MONGODB_DB: 'mahjong_test',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
  LOG_LEVEL: 'silent',
});

describe('MongoService', () => {
  let service: MongoService | null = null;

  afterEach(async () => {
    await service?.onModuleDestroy();
    service = null;
  });

  it('creates a connection without connecting', () => {
    service = new MongoService(config, new AppLogger(config));
    expect(service.isConnected).toBe(false);
    expect(service.getConnection().readyState).toBe(0);
  });

  it('reports down, fast, while the database is unreachable', async () => {
    service = new MongoService(config, new AppLogger(config));
    const status = await service.ping(200);
    expect(status.status).toBe('down');
    expect(status.error).toBeTruthy();
    expect(status.latencyMs).toBeUndefined();
  });

  it('survives an error event without taking the process down', () => {
    service = new MongoService(config, new AppLogger(config));
    expect(() =>
      service?.getConnection().emit('error', new Error('replica set stepped down')),
    ).not.toThrow();
  });
});
