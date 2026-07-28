import { Inject, Injectable } from '@nestjs/common';
import type { LoggerService } from '@nestjs/common';
import { pino } from 'pino';
import type { Logger as PinoLogger } from 'pino';

import { APP_CONFIG } from '../config/app-config.js';
import type { AppConfig } from '../config/app-config.js';

/**
 * Correlation fields carried by every table-scoped log line, so a whole game is reconstructible
 * with `grep gameId` (`docs/06-backend.md` §5, `docs/11-nonfunctional.md` §5).
 */
export interface TableLogContext {
  tableId: string;
  gameId?: string;
  handIndex?: number;
  seq?: number;
}

export function createRootLogger(config: AppConfig): PinoLogger {
  return pino({
    level: config.log.level,
    base: { service: 'mahjong-backend', env: config.nodeEnv },
    redact: {
      paths: ['req.headers.authorization', 'token', '*.token', 'password', '*.password'],
      censor: '[redacted]',
    },
    ...(config.log.pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'HH:MM:ss.l' },
          },
        }
      : {}),
  });
}

/**
 * Nest's `LoggerService` backed by pino, plus the child-logger helpers the table actor uses.
 *
 * Nest passes an optional trailing `context` string to every level method; it is lifted into a
 * structured `context` field rather than being concatenated into the message.
 */
@Injectable()
export class AppLogger implements LoggerService {
  private readonly root: PinoLogger;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.root = createRootLogger(config);
  }

  /** The underlying pino instance, for callers that want structured logging directly. */
  get pino(): PinoLogger {
    return this.root;
  }

  /** A child logger bound to a component name. */
  forContext(context: string): PinoLogger {
    return this.root.child({ context });
  }

  /** A child logger bound to a table/game, carrying the correlation ids on every line. */
  forTable(context: TableLogContext): PinoLogger {
    return this.root.child({
      tableId: context.tableId,
      ...(context.gameId === undefined ? {} : { gameId: context.gameId }),
      ...(context.handIndex === undefined ? {} : { handIndex: context.handIndex }),
      ...(context.seq === undefined ? {} : { seq: context.seq }),
    });
  }

  log(message: unknown, ...params: unknown[]): void {
    this.write('info', message, params);
  }

  error(message: unknown, ...params: unknown[]): void {
    this.write('error', message, params);
  }

  warn(message: unknown, ...params: unknown[]): void {
    this.write('warn', message, params);
  }

  debug(message: unknown, ...params: unknown[]): void {
    this.write('debug', message, params);
  }

  verbose(message: unknown, ...params: unknown[]): void {
    this.write('trace', message, params);
  }

  fatal(message: unknown, ...params: unknown[]): void {
    this.write('fatal', message, params);
  }

  private write(
    level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace',
    message: unknown,
    params: unknown[],
  ): void {
    const last = params.at(-1);
    const context = typeof last === 'string' ? last : undefined;
    const rest = context === undefined ? params : params.slice(0, -1);
    const bindings: Record<string, unknown> = context === undefined ? {} : { context };
    if (rest.length > 0) bindings['details'] = rest;

    if (message instanceof Error) {
      this.root[level]({ ...bindings, err: message }, message.message);
      return;
    }
    this.root[level](bindings, typeof message === 'string' ? message : JSON.stringify(message));
  }
}
