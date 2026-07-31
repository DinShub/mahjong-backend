/**
 * The socket gateway.
 *
 * Spec: `docs/05-realtime-protocol.md`; `docs/06-backend.md` §2 (`game`).
 *
 * Responsibilities, and *only* these:
 * - authenticate connections, map socket ↔ user ↔ seat
 * - route inbound events to the right `Table.enqueue`
 * - fan out projected events to sockets
 * - own the wall clock: arm/disarm prompt deadlines, translate expiry into actions
 * - rate limiting
 *
 * *"It contains **no rules logic**. If a rule question is being answered in the gateway, it's in the
 * wrong place."* The two places that come closest are `resolveEngineAction` and `project`, and
 * neither is implemented here — both live in `engine/` and are called by name.
 *
 * **Redaction happens in exactly one function.** A `Table` hands over unredacted events because
 * only this layer knows who is attached to a table and in what capacity; {@link GameGateway.event}
 * is the single place `project(event, viewer)` is called on the way out, and it is the only method
 * that emits `game:event`.
 */

import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Inject } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';
import type { Server, Socket } from 'socket.io';
import type { Logger as PinoLogger } from 'pino';
import type { ZodType } from 'zod';

import { PROTOCOL_VERSION } from '@contracts/protocol.js';
import type {
  Ack,
  ClientToServerEvents,
  ErrorCode,
  GameActionPayload,
  GameEndedPayload,
  GamePromptCancelledPayload,
  GameWaitsPayload,
  GameResyncPayload,
  GameStampPayload,
  GameStartedPayload,
  LobbyCancelPayload,
  LobbyQuickmatchPayload,
  PlayerAfkPayload,
  PlayerConnectionPayload,
  ProtocolError,
  ServerToClientEvents,
  TableCreatePayload,
  TableIdPayload,
  TableJoinPayload,
  TableReadyPayload,
  TableSetSeatPayload,
} from '@contracts/protocol.js';
import { CLIENT_EVENT_SCHEMAS, handshakeAuthSchema } from '@contracts/schemas.js';
import type { GameEvent, GameLength, PlayerInfo, Seat } from '@contracts/actions.js';
import { project } from '@contracts/project.js';
import type { Prompt, TableState } from '@contracts/views.js';
import { AppLogger } from '@infra/logging/logger.service.js';
import { USERS_REPOSITORY } from '@infra/mongo/repositories.js';
import type { UsersRepository } from '@infra/mongo/repositories.js';
import type { UserRecord } from '@infra/mongo/records.js';
import { WsJwtGuard } from '@modules/auth/jwt-auth.guard.js';
import { MatchmakingService } from '@modules/matchmaking/matchmaking.service.js';
import type { Ticket } from '@modules/matchmaking/matchmaking.service.js';
import { GameRecorder } from '@modules/tables/game-recorder.service.js';
import { TableService } from '@modules/tables/table.service.js';
import type { Table } from '@modules/tables/table.js';
import type { TableSink } from '@modules/tables/table-sink.js';

import { ConnectionRateLimiter } from './rate-limiter.js';
import type { LimitedEvent } from './rate-limiter.js';
import { SocketRegistry } from './socket-registry.js';
import type { SocketSession } from './socket-registry.js';

type GameSocket = Socket<ClientToServerEvents, ServerToClientEvents>;
type GameServer = Server<ClientToServerEvents, ServerToClientEvents>;

/** `docs/05-realtime-protocol.md` §8: ten per game, then disconnect and flag. */
const ILLEGAL_ACTION_LIMIT = 10;

function fail(
  code: ErrorCode,
  message: string,
  promptId?: string,
): { ok: false; error: ProtocolError } {
  return { ok: false, error: { code, message, ...(promptId === undefined ? {} : { promptId }) } };
}

@WebSocketGateway({ transports: ['websocket'] })
export class GameGateway
  implements OnGatewayConnection, OnGatewayDisconnect, OnApplicationBootstrap, TableSink
{
  /**
   * The io server. Not used for fan-out — every emit here is per socket, because a room broadcast
   * would send one payload to four seats and `project()` produces a different one for each.
   * Kept because the adapter needs somewhere to inject it and because a shutdown hook will want it.
   */
  @WebSocketServer()
  readonly server!: GameServer;

  private readonly log: PinoLogger;
  private readonly sockets = new SocketRegistry<GameSocket>();
  private readonly connections = new ConnectionRateLimiter();

  constructor(
    logger: AppLogger,
    private readonly guard: WsJwtGuard,
    private readonly tables: TableService,
    private readonly matchmaking: MatchmakingService,
    private readonly recorder: GameRecorder,
    @Inject(USERS_REPOSITORY) private readonly users: UsersRepository,
  ) {
    this.log = logger.forContext('GameGateway');
  }

  /**
   * Close the loop.
   *
   * `TableService` and `MatchmakingService` both need to talk back to sockets, and injecting the
   * gateway into them would be a dependency cycle Nest refuses. Wiring at bootstrap keeps the arrow
   * pointing one way: a table knows about a `TableSink`, never about a socket.
   */
  onApplicationBootstrap(): void {
    this.tables.attach(
      {
        sink: this,
        transportFor: (tableId, _seat, userId) => ({
          sendPrompt: (prompt) => {
            this.sendPrompt(tableId, userId, prompt);
          },
          // Never called. Events fan out from `TableSink.event` because a seat's occupant and a
          // seat's audience stop being the same thing the moment a bot takes over a disconnected
          // human's seat — see `tables/table-sink.ts`.
          sendEvent: () => undefined,
        }),
      },
      this.recorder,
    );

    this.matchmaking.attach(
      {
        queueStatus: (ticket, status) => {
          this.toUser(ticket.userId, 'lobby:queueStatus', status);
        },
        cancelled: (ticket, reason) => {
          this.toUser(ticket.userId, 'lobby:cancelled', { ticketId: ticket.ticketId, reason });
        },
      },
      (length, tickets) => {
        this.seatMatchedTable(length, tickets);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  async handleConnection(client: GameSocket): Promise<void> {
    if (!this.connections.allow(clientIp(client))) {
      this.reject(client, 'RATE_LIMITED', 'too many connection attempts');
      return;
    }

    const handshake = handshakeAuthSchema.safeParse(readHandshake(client));
    if (!handshake.success) {
      this.reject(client, 'BAD_REQUEST', 'malformed handshake: protocolVersion is required');
      return;
    }
    if (handshake.data.protocolVersion !== PROTOCOL_VERSION) {
      this.reject(
        client,
        'PROTOCOL_MISMATCH',
        `protocol ${String(handshake.data.protocolVersion)} is not supported; server speaks ${String(PROTOCOL_VERSION)}`,
      );
      return;
    }

    const user = await this.guard.authenticateHandshake(handshake.data.token);
    if (user === null) {
      this.reject(client, 'UNAUTHENTICATED', 'a valid access token is required');
      return;
    }

    const { session, demoted } = this.sockets.add(client, user);
    await client.join(`user:${user.id}`);
    for (const older of demoted)
      older.socket.emit('session:demoted', { reason: 'newer-connection' });

    client.emit('session:hello', {
      protocolVersion: PROTOCOL_VERSION,
      serverTime: Date.now(),
      userId: user.id,
    });

    // `docs/05-realtime-protocol.md` §6: the server tells a reconnecting client which table it
    // belongs to, so a client that lost its local state can still find its way back.
    const active = this.tables.activeTableFor(user.id);
    client.emit('user:activeTable', { tableId: active?.id ?? null });
    if (active !== undefined) this.attachToTable(session, active);

    this.log.info(
      { socketId: client.id, userId: user.id, demoted: demoted.length },
      'socket connected',
    );
    void this.users.touchLastSeen(user.id, new Date());
  }

  handleDisconnect(client: GameSocket): void {
    const session = this.sockets.get(client.id);
    const tableId = session?.tableId ?? null;
    const seat = session?.seat ?? null;
    this.sockets.remove(client.id);

    // Only leave the queue when the user has no socket left: closing one of two tabs must not
    // drop them out of matchmaking.
    if (session !== undefined && !this.sockets.isConnected(session.userId)) {
      this.matchmaking.cancelForUser(session.userId);
    }
    // …and only start the disconnect grace when nothing of theirs is still watching that seat.
    if (tableId !== null && seat !== null && !this.sockets.seatIsAttended(tableId, seat)) {
      this.tables.get(tableId)?.enqueue({ kind: 'connection', seat, connected: false });
    }
    this.log.info({ socketId: client.id }, 'socket disconnected');
  }

  /** Live sockets — readiness reporting and metrics. */
  get connectionCount(): number {
    return this.sockets.size;
  }

  // -------------------------------------------------------------------------
  // Lobby
  // -------------------------------------------------------------------------

  @SubscribeMessage('lobby:quickmatch')
  lobbyQuickmatch(
    @ConnectedSocket() client: GameSocket,
    @MessageBody() body: unknown,
  ): Promise<Ack<{ ticketId: string }>> {
    return this.handle<{ ticketId: string }>(client, 'lobby:quickmatch', body, (session, raw) => {
      const payload = raw as LobbyQuickmatchPayload;
      if (this.tables.activeTableFor(session.userId) !== undefined) {
        return fail('ALREADY_IN_GAME', 'you are already seated at a table');
      }
      const ticket = this.matchmaking.enqueue(
        session.userId,
        playerInfo(session.user),
        payload.length,
      );
      return { ok: true, ticketId: ticket.ticketId };
    });
  }

  @SubscribeMessage('lobby:cancel')
  lobbyCancel(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'lobby:cancel', body, (_session, raw) => {
      this.matchmaking.cancel((raw as LobbyCancelPayload).ticketId);
      // Cancelling an unknown ticket still succeeds: the client's goal is "not queued", and it is.
      return { ok: true };
    });
  }

  // -------------------------------------------------------------------------
  // Tables
  // -------------------------------------------------------------------------

  @SubscribeMessage('table:create')
  tableCreate(
    @ConnectedSocket() client: GameSocket,
    @MessageBody() body: unknown,
  ): Promise<Ack<{ tableId: string; inviteCode?: string }>> {
    return this.handle<{ tableId: string; inviteCode?: string }>(
      client,
      'table:create',
      body,
      (session, raw) => {
        const payload = raw as TableCreatePayload;
        if (this.tables.activeTableFor(session.userId) !== undefined) {
          return fail('ALREADY_IN_GAME', 'you are already seated at a table');
        }
        // The creator is seated in the first `open` seat (§3), so a payload with none asks for a
        // table its own creator cannot sit at. That used to succeed and produce one: no seat, no
        // Ready button, and `table:start` filling the last chair with a fourth bot, leaving the
        // person who made the table watching. Refusing it is the difference between a client bug
        // that is visible and one that looks like the game ignoring you.
        if (!payload.seats.some((seat) => seat.fill === 'open')) {
          return fail('ILLEGAL_ACTION', 'at least one seat must be open for you to sit in');
        }
        const table = this.tables.create({
          length: payload.length,
          isPrivate: payload.private,
          seats: [...payload.seats],
          host: { userId: session.userId, player: playerInfo(session.user) },
        });
        this.attachToTable(session, table);
        return {
          ok: true,
          tableId: table.id,
          ...(table.inviteCode === null ? {} : { inviteCode: table.inviteCode }),
        };
      },
    );
  }

  @SubscribeMessage('table:join')
  tableJoin(
    @ConnectedSocket() client: GameSocket,
    @MessageBody() body: unknown,
  ): Promise<Ack<{ tableId: string }>> {
    return this.handle<{ tableId: string }>(client, 'table:join', body, (session, raw) => {
      const payload = raw as TableJoinPayload;
      const table =
        payload.tableId !== undefined
          ? this.tables.get(payload.tableId)
          : this.tables.byInvite(payload.inviteCode ?? '');
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');

      // Rejoining a game in progress is a *reconnect*: the seat is already theirs.
      if (table.seatOf(session.userId) === null) {
        const other = this.tables.activeTableFor(session.userId);
        if (other !== undefined && other.id !== table.id) {
          return fail('ALREADY_IN_GAME', 'you are already seated at another table');
        }
        if (this.tables.seatUser(table, session.userId, playerInfo(session.user)) === null) {
          return fail('TABLE_FULL', 'every seat is taken');
        }
      }
      this.attachToTable(session, table);
      return { ok: true, tableId: table.id };
    });
  }

  @SubscribeMessage('table:leave')
  tableLeave(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'table:leave', body, (session, raw) => {
      const table = this.tables.get((raw as TableIdPayload).tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');

      // Taken before anything is torn down: `leaveSeat` only frees a seat while the table is still
      // `waiting`, and a player leaving a game in progress still has one to hand over.
      const held = table.seatOf(session.userId);
      const seat = table.leaveSeat(session.userId);
      this.sockets.leaveTable(session.socket.id);
      void session.socket.leave(`table:${table.id}`);
      if (seat !== null) {
        this.toTable(table.id, 'table:playerLeft', { seat, player: playerInfo(session.user) });
      } else if (held !== null && !this.sockets.seatIsAttended(table.id, held)) {
        // Mid-game, leaving *is* a disconnect (`table.ts`: "after it starts, leaving is a
        // disconnect, not a exit") — so say so, and the seat runs its grace and goes to a bot.
        // Without this the table is never told: the player is gone, their seat still reads as
        // online, and every one of its turns burns the full clock before timing out. The
        // `seatIsAttended` check is the same one `handleDisconnect` makes, because a second tab
        // watching that seat means nobody has actually left.
        table.enqueue({ kind: 'connection', seat: held, connected: false });
      }
      // `docs/06-backend.md` §2: a `waiting` table dies with its last participant.
      if (!table.hasHumans && table.currentStatus === 'waiting') this.tables.dispose(table.id);
      return { ok: true };
    });
  }

  @SubscribeMessage('table:setSeat')
  tableSetSeat(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'table:setSeat', body, (session, raw) => {
      const payload = raw as TableSetSeatPayload;
      const table = this.tables.get(payload.tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');
      if (table.hostUserId !== session.userId) return fail('NOT_SEATED', 'host only');

      const changed = this.tables.configureSeat(table, payload.seat, {
        fill: payload.fill,
        ...(payload.botLevel === undefined ? {} : { botLevel: payload.botLevel }),
      });
      return changed ? { ok: true } : fail('ILLEGAL_ACTION', 'that seat cannot be reconfigured');
    });
  }

  @SubscribeMessage('table:ready')
  tableReady(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'table:ready', body, (session, raw) => {
      const payload = raw as TableReadyPayload;
      const table = this.tables.get(payload.tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');
      const seat = table.seatOf(session.userId);
      if (seat === null) return fail('NOT_SEATED', 'you are not at this table');

      table.setReady(seat, payload.ready);
      if (table.allReady) this.tables.start(table);
      return { ok: true };
    });
  }

  @SubscribeMessage('table:start')
  tableStart(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'table:start', body, (session, raw) => {
      const table = this.tables.get((raw as TableIdPayload).tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');
      if (table.hostUserId !== session.userId) return fail('NOT_SEATED', 'host only');
      if (table.currentStatus !== 'waiting') return fail('ILLEGAL_ACTION', 'already started');

      this.tables.start(table);
      return { ok: true };
    });
  }

  /**
   * `spectate:join`.
   *
   * Open decision 2 in `tasks/backlog.md` — *"Spectator mode for **live** games — allowed at all?"*
   * — defaults to *"No live spectating of hidden info; finished-game replay only"*. That is exactly
   * what this is: a spectator's projection is `project(event, null)`, the same redaction every
   * opponent already gets, so no concealed tile reaches them. It is not a spectator *feature* and
   * does not pretend to be one; the replay viewer is M5's.
   */
  @SubscribeMessage('spectate:join')
  spectateJoin(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'spectate:join', body, (session, raw) => {
      const table = this.tables.get((raw as TableIdPayload).tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');
      this.attachToTable(session, table);
      return { ok: true };
    });
  }

  // -------------------------------------------------------------------------
  // Game
  // -------------------------------------------------------------------------

  @SubscribeMessage('game:action')
  gameAction(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'game:action', body, (session, raw) => {
      const payload = raw as GameActionPayload;
      const table = this.tables.get(payload.tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');

      const seat = table.seatOf(session.userId);
      // A demoted tab is *"a spectator of your own game"* (`docs/05-realtime-protocol.md` §1), so
      // it gets the spectator's answer rather than a code of its own.
      if (seat === null || !session.active) return fail('NOT_SEATED', 'this socket may not act');

      // The acknowledgement is whatever the *actor* decides, never what the gateway guesses: the
      // action is queued, and this promise settles when the table has actually applied or refused
      // it. That is what makes `{ ok: true }` mean "this is now part of the game".
      return new Promise<Ack>((resolve) => {
        table.enqueue({
          kind: 'action',
          seat,
          promptId: payload.promptId,
          action: payload.action,
          automated: false,
          respond: (rejection) => {
            if (rejection === null) {
              resolve({ ok: true });
              return;
            }
            if (rejection === 'ILLEGAL_ACTION') this.countIllegalAction(session, table);
            resolve(fail(rejection, rejectionMessage(rejection), payload.promptId));
          },
        });
      });
    });
  }

  @SubscribeMessage('game:resync')
  gameResync(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'game:resync', body, (session, raw) => {
      const table = this.tables.get((raw as GameResyncPayload).tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');
      this.sendSnapshot(session, table);
      return { ok: true };
    });
  }

  @SubscribeMessage('game:stamp')
  gameStamp(@ConnectedSocket() client: GameSocket, @MessageBody() body: unknown): Promise<Ack> {
    return this.handle(client, 'game:stamp', body, (session, raw) => {
      const payload = raw as GameStampPayload;
      const table = this.tables.get(payload.tableId);
      if (table === undefined) return fail('TABLE_NOT_FOUND', 'no such table');
      const seat = table.seatOf(session.userId);
      if (seat === null) return fail('NOT_SEATED', 'spectators may not stamp');

      this.toTable(table.id, 'game:stamp', { seat, stampId: payload.stampId });
      return { ok: true };
    });
  }

  // -------------------------------------------------------------------------
  // TableSink — everything a table says, on its way to a socket
  // -------------------------------------------------------------------------

  tableState(tableId: string, state: TableState): void {
    const table = this.tables.get(tableId);
    // Per socket rather than to a room: `inviteCode` is only for participants.
    for (const session of this.sockets.atTable(tableId)) {
      session.socket.emit('table:state', table?.tableState(session.userId) ?? state);
    }
  }

  started(tableId: string, payload: GameStartedPayload): void {
    this.toTable(tableId, 'game:started', payload);
  }

  /**
   * The one place an engine event becomes something a client can see.
   *
   * `project(event, viewer)` per socket: the seat's own view for a seated player, `null` for a
   * spectator or for a demoted tab. Nothing else in this file emits `game:event`.
   */
  event(tableId: string, message: { seq: number; ts: number; event: GameEvent }): void {
    for (const session of this.sockets.atTable(tableId)) {
      session.socket.emit('game:event', {
        seq: message.seq,
        ts: message.ts,
        payload: project(message.event, session.seat),
      });
      if (message.event.t === 'hand-start') session.limiter.handStarted();
    }
  }

  promptCancelled(tableId: string, seat: Seat, payload: GamePromptCancelledPayload): void {
    for (const session of this.sockets.atTable(tableId)) {
      if (session.seat === seat) session.socket.emit('game:promptCancelled', payload);
    }
  }

  /**
   * **[M5]** A seat's own waits, to that seat only.
   *
   * `session.seat === seat` is the whole redaction rule for this event, and it is the same test
   * `promptCancelled` uses. A seat's waits follow from its concealed hand, so broadcasting them
   * would hand every opponent the shape of a hand they are supposed to be reading — the one leak
   * `PlayerView` is otherwise built to make impossible.
   *
   * A spectator watching a seat gets nothing: `session.seat` is `null` for them, so the comparison
   * is false, and that is deliberate — `tasks/backlog.md` decision 2 allows no live spectating of
   * hidden information.
   */
  waits(tableId: string, seat: Seat, payload: GameWaitsPayload): void {
    for (const session of this.sockets.atTable(tableId)) {
      if (session.seat === seat) session.socket.emit('game:waits', payload);
    }
  }

  ended(tableId: string, payload: GameEndedPayload): void {
    this.toTable(tableId, 'game:ended', payload);
    // `docs/06-backend.md` §2: disposal on game end + 60 s, to let clients fetch results.
    this.tables.scheduleDisposal(tableId);
  }

  connection(
    tableId: string,
    kind: 'disconnected' | 'reconnected',
    payload: PlayerConnectionPayload,
  ): void {
    this.toTable(
      tableId,
      kind === 'disconnected' ? 'player:disconnected' : 'player:reconnected',
      payload,
    );
  }

  afk(tableId: string, payload: PlayerAfkPayload): void {
    this.toTable(tableId, 'player:afk', payload);
  }

  frozen(tableId: string, reason: string): void {
    // `docs/06-backend.md` §5: the table is out of service and every attached client resyncs
    // rather than continuing on a state the server has stopped advancing.
    this.log.error({ tableId, reason }, 'a table froze; forcing a resync');
    const table = this.tables.get(tableId);
    if (table === undefined) return;
    for (const session of this.sockets.atTable(tableId)) {
      session.socket.emit('error', { code: 'INTERNAL', message: 'table resynchronising' });
      this.sendSnapshot(session, table);
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * The shape every handler shares: rate limit, validate, resolve the session, answer.
   *
   * `docs/11-nonfunctional.md` §6 makes an unvalidated payload reaching a service a review blocker,
   * and this is the only path an inbound payload has. The schema is looked up by event name in
   * `CLIENT_EVENT_SCHEMAS`, so an event added without one is a type error rather than a hole.
   *
   * The acknowledgement is the handler's **return value**, which is how `@nestjs/websockets`
   * delivers one; `game:action` returns a promise that the table's responder settles, so a client
   * learns whether its action was accepted from the actor that accepted it rather than from the
   * gateway's guess.
   */
  private async handle<R = Record<never, never>>(
    client: GameSocket,
    event: keyof typeof CLIENT_EVENT_SCHEMAS,
    body: unknown,
    run: (session: SocketSession<GameSocket>, payload: unknown) => Ack<R> | Promise<Ack<R>>,
  ): Promise<Ack<R>> {
    const session = this.sockets.get(client.id);
    if (session === undefined) return fail('UNAUTHENTICATED', 'socket is not authenticated');

    if (isLimited(event) && !session.limiter.allow(event)) {
      this.reject(client, 'RATE_LIMITED', `${event} rate limit exceeded`);
      return fail('RATE_LIMITED', `${event} rate limit exceeded`);
    }

    const schema = CLIENT_EVENT_SCHEMAS[event] as ZodType;
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return fail('BAD_REQUEST', parsed.error.issues[0]?.message ?? 'invalid payload');
    }

    try {
      return await run(session, parsed.data);
    } catch (error) {
      // A global exception filter cannot see a socket handler's acknowledgement, so the mapping to
      // a stable code happens here: a bug in one handler answers one client and nothing else
      // notices (`docs/06-backend.md` §5).
      this.log.error({ err: error, event, userId: session.userId }, 'gateway handler failed');
      return fail('INTERNAL', 'the server could not handle that');
    }
  }

  private attachToTable(session: SocketSession<GameSocket>, table: Table): void {
    const seat = table.seatOf(session.userId);
    this.sockets.joinTable(session.socket.id, table.id, seat);
    void session.socket.join(`table:${table.id}`);

    session.socket.emit('table:state', table.tableState(session.userId));
    if (table.currentStatus !== 'waiting') this.sendSnapshot(session, table);

    if (seat !== null) {
      table.enqueue({ kind: 'connection', seat, connected: true });
      this.toTable(table.id, 'table:playerJoined', { seat, player: playerInfo(session.user) });
    }
  }

  /**
   * `game:snapshot` — *"full projected state, for join/reconnect/desync"*.
   *
   * `docs/05-realtime-protocol.md` §6: *"Client replaces its state wholesale — it does **not** try
   * to merge. Snapshot-over-merge is the rule for every resync path."*
   */
  private sendSnapshot(session: SocketSession<GameSocket>, table: Table): void {
    session.socket.emit('game:snapshot', {
      seq: table.currentSeq,
      view: table.viewFor(session.seat),
    });
  }

  private sendPrompt(tableId: string, userId: string, prompt: Prompt): void {
    // Every one of the user's sockets, not only the active one: a second tab that renders the
    // prompt and refuses input locally is better than a tab that looks frozen.
    for (const session of this.sockets.forUser(userId)) {
      if (session.tableId === tableId) session.socket.emit('game:prompt', prompt);
    }
  }

  /**
   * Ten illegal actions in a game.
   *
   * `docs/05-realtime-protocol.md` §8. An action that was never in `prompt.options` cannot come
   * from a client following the protocol, so ten of them is either a broken client or someone
   * probing; both get disconnected, and the account is flagged so the second case stays visible.
   */
  private countIllegalAction(session: SocketSession<GameSocket>, table: Table): void {
    session.illegalActions += 1;
    if (session.illegalActions < ILLEGAL_ACTION_LIMIT) return;
    this.log.warn(
      { userId: session.userId, tableId: table.id, count: session.illegalActions },
      'illegal-action limit reached; disconnecting and flagging',
    );
    void this.users.flagIllegalActions(session.userId, new Date());
    this.reject(session.socket, 'ILLEGAL_ACTION', 'too many illegal actions');
  }

  private seatMatchedTable(length: GameLength, tickets: readonly Ticket[]): void {
    const [first, ...rest] = tickets;
    if (first === undefined) return;

    const table = this.tables.create({
      length,
      isPrivate: false,
      seats: [{ fill: 'open' }, { fill: 'open' }, { fill: 'open' }, { fill: 'open' }],
      host: { userId: first.userId, player: first.player },
    });
    for (const ticket of rest) this.tables.seatUser(table, ticket.userId, ticket.player);

    for (const ticket of tickets) {
      this.toUser(ticket.userId, 'lobby:matched', { tableId: table.id });
      for (const session of this.sockets.forUser(ticket.userId)) this.attachToTable(session, table);
    }
    // Any seat still empty becomes a bot, and the game starts — `docs/06-backend.md` §2.
    this.tables.start(table);
  }

  private toTable<E extends keyof ServerToClientEvents>(
    tableId: string,
    event: E,
    payload: Parameters<ServerToClientEvents[E]>[0],
  ): void {
    for (const session of this.sockets.atTable(tableId)) {
      (session.socket.emit as (name: string, body: unknown) => void)(event, payload);
    }
  }

  private toUser<E extends keyof ServerToClientEvents>(
    userId: string,
    event: E,
    payload: Parameters<ServerToClientEvents[E]>[0],
  ): void {
    for (const session of this.sockets.forUser(userId)) {
      (session.socket.emit as (name: string, body: unknown) => void)(event, payload);
    }
  }

  private reject(client: GameSocket, code: ErrorCode, message: string): void {
    this.log.warn({ socketId: client.id, code }, 'closing socket');
    client.emit('error', { code, message });
    client.disconnect(true);
  }
}

function isLimited(event: string): event is LimitedEvent {
  return event === 'game:action' || event === 'game:stamp' || event === 'game:resync';
}

function rejectionMessage(rejection: string): string {
  switch (rejection) {
    case 'STALE_PROMPT':
      return 'that prompt has already been answered or has expired';
    case 'ILLEGAL_ACTION':
      return 'that action was not among the options you were offered';
    case 'TABLE_NOT_FOUND':
      return 'no such table';
    case 'INTERNAL':
      return 'the table is not accepting actions';
    default:
      return rejection;
  }
}

function playerInfo(user: UserRecord): PlayerInfo {
  return {
    userId: user.id,
    displayName: user.displayName,
    avatarId: user.avatarId,
    isBot: false,
    botLevel: null,
  };
}

function readHandshake(client: GameSocket): { token?: unknown; protocolVersion?: unknown } {
  const auth = (client.handshake.auth ?? {}) as Record<string, unknown>;
  const query = client.handshake.query;
  return {
    token: auth['token'] ?? query['token'],
    protocolVersion: auth['protocolVersion'] ?? query['protocolVersion'],
  };
}

/** Behind a proxy the socket's own address is the proxy's; `trustProxy` is set in `main.ts`. */
function clientIp(client: GameSocket): string {
  const forwarded = client.handshake.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0]?.trim() ?? client.handshake.address;
  }
  return client.handshake.address;
}
