import type { BotLevel } from '@contracts/actions.js';

import { parseEnv } from './env.schema.js';
import type { Env } from './env.schema.js';

/** Injection token for {@link AppConfig}. */
export const APP_CONFIG = Symbol('APP_CONFIG');

export type LogLevel = Env['LOG_LEVEL'];

/**
 * How long a bot waits before answering: `human` is the 400–1200 ms jitter of
 * `docs/10-bots.md` §3, `instant` removes it. Kept as the profile *name* rather than a
 * `PacingConfig` so that `infra/` does not import from `modules/`; `TableService` resolves it.
 */
export type BotPacingProfile = Env['BOT_PACING'];

/**
 * The validated, shaped configuration every module consumes. Nothing reads `process.env`
 * directly — that way the whole surface is in one schema and one type.
 */
export interface AppConfig {
  readonly nodeEnv: Env['NODE_ENV'];
  readonly isProduction: boolean;
  readonly port: number;
  readonly mongo: {
    readonly uri: string;
    readonly dbName: string;
    readonly maxPoolSize: number;
  };
  readonly jwt: {
    readonly accessSecret: string;
    readonly refreshSecret: string;
    readonly accessTtlSeconds: number;
    readonly refreshTtlDays: number;
  };
  readonly cors: { readonly origins: readonly string[] };
  readonly socket: { readonly origins: readonly string[] };
  readonly log: { readonly level: LogLevel; readonly pretty: boolean };
  readonly bots: { readonly defaultLevel: BotLevel; readonly pacing: BotPacingProfile };
  readonly clock: {
    readonly turnBaseSeconds: number;
    readonly turnBankSeconds: number;
    readonly disconnectGraceSeconds: number;
  };
}

export function toAppConfig(env: Env): AppConfig {
  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    port: env.PORT,
    mongo: Object.freeze({
      uri: env.MONGODB_URI,
      dbName: env.MONGODB_DB,
      maxPoolSize: env.MONGODB_MAX_POOL_SIZE,
    }),
    jwt: Object.freeze({
      accessSecret: env.JWT_ACCESS_SECRET,
      refreshSecret: env.JWT_REFRESH_SECRET,
      accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS,
      refreshTtlDays: env.JWT_REFRESH_TTL_DAYS,
    }),
    cors: Object.freeze({ origins: Object.freeze(env.CORS_ORIGINS) }),
    socket: Object.freeze({ origins: Object.freeze(env.SOCKET_ORIGINS) }),
    log: Object.freeze({ level: env.LOG_LEVEL, pretty: env.LOG_PRETTY }),
    bots: Object.freeze({ defaultLevel: env.BOT_DEFAULT_LEVEL, pacing: env.BOT_PACING }),
    clock: Object.freeze({
      turnBaseSeconds: env.TURN_BASE_SECONDS,
      turnBankSeconds: env.TURN_BANK_SECONDS,
      disconnectGraceSeconds: env.DISCONNECT_GRACE_SECONDS,
    }),
  });
}

/** Validate a raw environment and shape it. Throws on the first boot with a bad `.env`. */
export function loadConfig(raw: NodeJS.ProcessEnv | Record<string, unknown>): AppConfig {
  return toAppConfig(parseEnv(raw));
}
