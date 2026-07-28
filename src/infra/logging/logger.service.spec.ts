import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../config/app-config.js';
import type { AppConfig } from '../config/app-config.js';
import { AppLogger } from './logger.service.js';

const config: AppConfig = loadConfig({
  MONGODB_URI: 'mongodb://localhost:27017',
  MONGODB_DB: 'mahjong_test',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
  // Silent keeps the suite's output clean; the spies below still observe every call.
  LOG_LEVEL: 'silent',
});

describe('AppLogger', () => {
  let logger: AppLogger;

  beforeEach(() => {
    logger = new AppLogger(config);
  });

  it('binds the table correlation ids onto every child line', () => {
    const child = logger.forTable({ tableId: 't1', gameId: 'g1', handIndex: 3, seq: 42 });
    expect(child.bindings()).toMatchObject({ tableId: 't1', gameId: 'g1', handIndex: 3, seq: 42 });
  });

  it('omits correlation fields that are not known yet', () => {
    const bindings = logger.forTable({ tableId: 't1' }).bindings();
    expect(bindings).toMatchObject({ tableId: 't1' });
    expect(bindings).not.toHaveProperty('gameId');
    expect(bindings).not.toHaveProperty('seq');
  });

  it('tags the service and environment at the root', () => {
    expect(logger.pino.bindings()).toMatchObject({
      service: 'mahjong-backend',
      env: 'development',
    });
  });

  it("lifts Nest's trailing context argument into a structured field", () => {
    const info = vi.spyOn(logger.pino, 'info');
    logger.log('table created', 'TableService');
    expect(info).toHaveBeenCalledWith({ context: 'TableService' }, 'table created');
  });

  it('logs an Error with its stack under `err`', () => {
    const error = vi.spyOn(logger.pino, 'error');
    const boom = new Error('boom');
    logger.error(boom, 'GameGateway');
    expect(error).toHaveBeenCalledWith({ context: 'GameGateway', err: boom }, 'boom');
  });

  it('maps verbose to trace and exposes fatal', () => {
    const trace = vi.spyOn(logger.pino, 'trace');
    const fatal = vi.spyOn(logger.pino, 'fatal');
    logger.verbose('noisy');
    logger.fatal('unrecoverable');
    expect(trace).toHaveBeenCalled();
    expect(fatal).toHaveBeenCalled();
  });
});
