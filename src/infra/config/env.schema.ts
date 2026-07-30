import { z } from 'zod';

/**
 * Environment contract — `docs/06-backend.md` §4.
 *
 * The process refuses to start on a missing or malformed variable rather than failing at 3 a.m.
 * on the first request that touches it. Every variable here is documented in `.env.example`.
 */

const csvOrigins = z
  .string()
  .min(1)
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  )
  .refine((origins) => origins.length > 0, 'at least one origin is required')
  .refine(
    (origins) => !origins.includes('*'),
    "'*' is not an allowed origin — CORS and socket origins are always an explicit allowlist",
  );

const secret = z.string().min(32, 'secrets must be at least 32 characters');

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),

    MONGODB_URI: z
      .string()
      .min(1)
      .refine(
        (uri) => uri.startsWith('mongodb://') || uri.startsWith('mongodb+srv://'),
        'must be a mongodb:// or mongodb+srv:// connection string',
      ),
    MONGODB_DB: z.string().min(1),
    MONGODB_MAX_POOL_SIZE: z.coerce.number().int().min(1).max(500).default(20),

    JWT_ACCESS_SECRET: secret,
    JWT_REFRESH_SECRET: secret,
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
    JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).default(60),

    CORS_ORIGINS: csvOrigins,
    SOCKET_ORIGINS: csvOrigins,

    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    LOG_PRETTY: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),

    BOT_DEFAULT_LEVEL: z.enum(['easy', 'normal', 'hard']).default('normal'),
    BOT_PACING: z.enum(['human', 'instant']).default('human'),

    TURN_BASE_SECONDS: z.coerce.number().int().min(1).default(5),
    TURN_BANK_SECONDS: z.coerce.number().int().min(0).default(20),
    DISCONNECT_GRACE_SECONDS: z.coerce.number().int().min(0).default(60),
  })
  .refine(
    (env) => env.JWT_ACCESS_SECRET !== env.JWT_REFRESH_SECRET,
    'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ',
  )
  .refine(
    (env) => !(env.NODE_ENV === 'production' && env.BOT_PACING === 'instant'),
    'BOT_PACING=instant is for the test suite and the load harness only — a bot that answers in 3 ms makes the game feel broken (docs/10-bots.md §3), so it is refused when NODE_ENV=production',
  );

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvValidationError';
  }
}

/** Parse and validate a raw environment. Throws {@link EnvValidationError} listing *every* problem. */
export function parseEnv(raw: NodeJS.ProcessEnv | Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (result.success) return result.data;

  const issues = result.error.issues.map((issue) => {
    const path = issue.path.join('.');
    return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
  });
  throw new EnvValidationError(issues);
}
