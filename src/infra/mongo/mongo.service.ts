import { Inject, Injectable } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
// mongoose is CJS: `ConnectionStates` is a property of the default export, not a named ESM
// export. Importing it by name type-checks and passes under the test transpiler, then fails at
// runtime under real Node ESM — hence `npm run smoke` in CI.
import mongoose from 'mongoose';
import type { Connection } from 'mongoose';

const { ConnectionStates } = mongoose;
import type { Logger as PinoLogger } from 'pino';

import { APP_CONFIG } from '../config/app-config.js';
import type { AppConfig } from '../config/app-config.js';
import { AppLogger } from '../logging/logger.service.js';

export interface MongoStatus {
  status: 'up' | 'down';
  readyState: number;
  latencyMs?: number;
  error?: string;
  attempts: number;
}

const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;
const SERVER_SELECTION_TIMEOUT_MS = 5_000;
const DEFAULT_PING_TIMEOUT_MS = 2_000;

/**
 * The Mongoose connection, with retry.
 *
 * Connecting happens in the background and a failure does **not** abort boot: the process stays
 * live, `/health/ready` reports `not-ready`, and the retry loop keeps going with exponential
 * backoff. A database blip should make the instance unready, not crash-loop it — and it keeps
 * the socket handshake demonstrable without a database.
 *
 * Mongoose types never escape the repository layer (`docs/09-database.md`); this service is the
 * only place the raw connection is handed out.
 */
@Injectable()
export class MongoService implements OnModuleInit, OnModuleDestroy {
  private readonly connection: Connection;
  private readonly log: PinoLogger;
  private readonly config: AppConfig;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private attempts = 0;
  private lastError: string | null = null;

  constructor(@Inject(APP_CONFIG) config: AppConfig, logger: AppLogger) {
    this.config = config;
    this.log = logger.forContext('MongoService');
    this.connection = mongoose.createConnection();

    this.connection.on('connected', () => {
      this.lastError = null;
      this.log.info({ db: this.config.mongo.dbName }, 'mongo connected');
    });
    this.connection.on('disconnected', () => {
      if (!this.stopped) this.log.warn('mongo disconnected');
    });
    // An unhandled 'error' on an EventEmitter throws, so this listener is not optional.
    this.connection.on('error', (error: unknown) => {
      this.lastError = errorMessage(error);
      this.log.error({ err: error }, 'mongo connection error');
    });
  }

  onModuleInit(): void {
    void this.connectWithRetry();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    try {
      await this.connection.close();
    } catch (error) {
      this.log.warn({ err: error }, 'error while closing the mongo connection');
    }
  }

  /** The raw connection. Repositories only — services receive plain domain objects. */
  getConnection(): Connection {
    return this.connection;
  }

  get isConnected(): boolean {
    return this.connection.readyState === ConnectionStates.connected;
  }

  /** Readiness probe: a real round-trip to the server, bounded by `timeoutMs`. */
  async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS): Promise<MongoStatus> {
    const base = { readyState: this.connection.readyState, attempts: this.attempts };
    const db = this.connection.db;
    if (!this.isConnected || db === undefined) {
      return { ...base, status: 'down', error: this.lastError ?? 'not connected' };
    }

    const startedAt = process.hrtime.bigint();
    try {
      await withTimeout(db.admin().command({ ping: 1 }), timeoutMs, 'mongo ping timed out');
      const latencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      return { ...base, status: 'up', latencyMs: Math.round(latencyMs * 100) / 100 };
    } catch (error) {
      return { ...base, status: 'down', error: errorMessage(error) };
    }
  }

  private async connectWithRetry(): Promise<void> {
    while (!this.stopped && !this.isConnected) {
      this.attempts += 1;
      try {
        await this.connection.openUri(this.config.mongo.uri, {
          dbName: this.config.mongo.dbName,
          maxPoolSize: this.config.mongo.maxPoolSize,
          serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS,
          retryWrites: true,
          w: 'majority',
          readPreference: 'primary',
        });
        return;
      } catch (error) {
        this.lastError = errorMessage(error);
        if (this.stopped) return;
        const delayMs = Math.min(
          INITIAL_RETRY_DELAY_MS * 2 ** (this.attempts - 1),
          MAX_RETRY_DELAY_MS,
        );
        this.log.error(
          { err: error, attempt: this.attempts, retryInMs: delayMs },
          'mongo connection failed; retrying',
        );
        await this.sleep(delayMs);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.retryTimer = setTimeout(resolve, ms);
      // Never hold the process open on a retry timer.
      this.retryTimer.unref?.();
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
