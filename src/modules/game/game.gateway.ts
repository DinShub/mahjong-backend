import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import type { Logger as PinoLogger } from 'pino';

import { PROTOCOL_VERSION } from '@contracts/protocol.js';
import type { ClientToServerEvents, ErrorCode, ServerToClientEvents } from '@contracts/protocol.js';
import { handshakeAuthSchema } from '@contracts/schemas.js';
import { AppLogger } from '@infra/logging/logger.service.js';

type GameSocket = Socket<ClientToServerEvents, ServerToClientEvents>;
type GameServer = Server<ClientToServerEvents, ServerToClientEvents>;

/**
 * The socket gateway. Responsibilities are strictly: authenticate connections, map
 * socket ↔ user ↔ seat, route inbound events to a table's queue, fan out projected events, own
 * the wall-clock, rate-limit. It contains **no rules logic** — if a rule question is being
 * answered here, it is in the wrong place (`docs/06-backend.md` §2).
 *
 * M0 implements the handshake only: protocol-version check plus `session:hello`. Authentication
 * (`WsJwtGuard`), table routing, prompts and rate limits arrive with M3.
 */
@WebSocketGateway({ transports: ['websocket'] })
export class GameGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private readonly server!: GameServer;

  private readonly log: PinoLogger;

  constructor(logger: AppLogger) {
    this.log = logger.forContext('GameGateway');
  }

  handleConnection(client: GameSocket): void {
    const handshake = handshakeAuthSchema.safeParse(readHandshake(client));

    if (!handshake.success) {
      this.reject(client, 'BAD_REQUEST', 'malformed handshake: protocolVersion is required');
      return;
    }

    if (handshake.data.protocolVersion !== PROTOCOL_VERSION) {
      this.reject(
        client,
        'PROTOCOL_MISMATCH',
        `protocol ${handshake.data.protocolVersion} is not supported; server speaks ${PROTOCOL_VERSION}`,
      );
      return;
    }

    // TODO(M3): verify the access JWT (`WsJwtGuard`), reject unauthenticated sockets, join
    // `user:<userId>`, and demote older sockets of the same user via `session:demoted`.
    this.log.info({ socketId: client.id }, 'socket connected');

    client.emit('session:hello', {
      protocolVersion: PROTOCOL_VERSION,
      serverTime: Date.now(),
      userId: null,
    });
  }

  handleDisconnect(client: GameSocket): void {
    this.log.info({ socketId: client.id }, 'socket disconnected');
  }

  /** Number of live sockets — used by readiness reporting and metrics from M3. */
  get connectionCount(): number {
    return this.server.sockets.sockets.size;
  }

  private reject(client: GameSocket, code: ErrorCode, message: string): void {
    this.log.warn({ socketId: client.id, code }, 'rejecting socket');
    client.emit('error', { code, message });
    client.disconnect(true);
  }
}

function readHandshake(client: GameSocket): { token?: unknown; protocolVersion?: unknown } {
  const auth = (client.handshake.auth ?? {}) as Record<string, unknown>;
  const query = client.handshake.query;
  return {
    token: auth['token'] ?? query['token'],
    protocolVersion: auth['protocolVersion'] ?? query['protocolVersion'],
  };
}
