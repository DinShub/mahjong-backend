import { describe, expect, it } from 'vitest';

import { loadConfig } from './app-config.js';
import { EnvValidationError, parseEnv } from './env.schema.js';

const VALID = {
  MONGODB_URI: 'mongodb://localhost:27017',
  MONGODB_DB: 'mahjong_test',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
} as const;

describe('env validation', () => {
  it('applies the documented defaults', () => {
    const env = parseEnv(VALID);
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.BOT_DEFAULT_LEVEL).toBe('normal');
    expect(env.BOT_PACING).toBe('human');
    expect(env.TURN_BASE_SECONDS).toBe(5);
    expect(env.TURN_BANK_SECONDS).toBe(20);
    expect(env.DISCONNECT_GRACE_SECONDS).toBe(60);
  });

  it('refuses to start without the required variables, and lists all of them', () => {
    try {
      parseEnv({});
      expect.unreachable('parseEnv should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const { issues } = error as EnvValidationError;
      expect(issues.some((issue) => issue.startsWith('MONGODB_URI'))).toBe(true);
      expect(issues.some((issue) => issue.startsWith('MONGODB_DB'))).toBe(true);
      expect(issues.some((issue) => issue.startsWith('JWT_ACCESS_SECRET'))).toBe(true);
      expect(issues.some((issue) => issue.startsWith('CORS_ORIGINS'))).toBe(true);
      expect(issues.length).toBeGreaterThanOrEqual(6);
    }
  });

  it('rejects a connection string that is not mongodb', () => {
    expect(() => parseEnv({ ...VALID, MONGODB_URI: 'postgres://localhost' })).toThrow(
      EnvValidationError,
    );
  });

  it('rejects short or identical JWT secrets', () => {
    expect(() => parseEnv({ ...VALID, JWT_ACCESS_SECRET: 'short' })).toThrow(EnvValidationError);
    expect(() => parseEnv({ ...VALID, JWT_REFRESH_SECRET: VALID.JWT_ACCESS_SECRET })).toThrow(
      EnvValidationError,
    );
  });

  it('splits origin allowlists and never accepts *', () => {
    const env = parseEnv({ ...VALID, CORS_ORIGINS: 'http://a.test, https://b.test ' });
    expect(env.CORS_ORIGINS).toEqual(['http://a.test', 'https://b.test']);
    expect(() => parseEnv({ ...VALID, CORS_ORIGINS: '*' })).toThrow(EnvValidationError);
    expect(() => parseEnv({ ...VALID, SOCKET_ORIGINS: 'http://a.test,*' })).toThrow(
      EnvValidationError,
    );
  });

  it('allows instant bot pacing outside production, and refuses it inside', () => {
    expect(parseEnv({ ...VALID, BOT_PACING: 'instant' }).BOT_PACING).toBe('instant');
    expect(() => parseEnv({ ...VALID, NODE_ENV: 'production', BOT_PACING: 'instant' })).toThrow(
      EnvValidationError,
    );
    // The production default is still allowed to be stated explicitly.
    expect(parseEnv({ ...VALID, NODE_ENV: 'production', BOT_PACING: 'human' }).BOT_PACING).toBe(
      'human',
    );
  });

  it('coerces numeric variables and range-checks them', () => {
    expect(parseEnv({ ...VALID, PORT: '8080' }).PORT).toBe(8080);
    expect(() => parseEnv({ ...VALID, PORT: '0' })).toThrow(EnvValidationError);
    expect(() => parseEnv({ ...VALID, PORT: 'http' })).toThrow(EnvValidationError);
  });
});

describe('config shaping', () => {
  it('produces a frozen, grouped config', () => {
    const config = loadConfig({
      ...VALID,
      NODE_ENV: 'production',
      LOG_PRETTY: 'true',
      PORT: '4000',
    });
    expect(config.isProduction).toBe(true);
    expect(config.port).toBe(4000);
    expect(config.mongo.dbName).toBe('mahjong_test');
    expect(config.log.pretty).toBe(true);
    expect(config.clock.turnBaseSeconds).toBe(5);
    expect(config.bots.pacing).toBe('human');
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.mongo)).toBe(true);
  });
});
