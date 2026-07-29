/**
 * socket ↔ user ↔ seat.
 *
 * Spec: `docs/05-realtime-protocol.md` §1; `docs/06-backend.md` §2 (`game`).
 *
 * > One user MAY have multiple sockets (e.g. two tabs); the newest becomes the *active* socket for
 * > input, older ones are demoted to read-only and told so via `session:demoted`. Both still
 * > receive game events, so a second tab is a spectator of your own game rather than a source of
 * > double-actions.
 *
 * That sentence is the whole of this file. Two consequences that are easy to get wrong:
 *
 * - **Demotion is per user, not per table.** A second tab opened on the lobby demotes the tab that
 *   is in a game, because "newest wins" is the only rule a client can reason about without a
 *   round trip.
 * - **A demoted socket keeps its rooms.** It is still sent every event; it is only refused input.
 *   Removing it from the table would turn a stray tab into a blind spot.
 */

import type { Seat } from '@contracts/actions.js';
import type { UserRecord } from '@infra/mongo/records.js';

import { SocketRateLimiter } from './rate-limiter.js';

/** The minimum a socket has to look like. Keeps this file testable without a real io server. */
export interface RegisteredSocket {
  readonly id: string;
  emit(event: string, ...args: unknown[]): unknown;
  disconnect(close?: boolean): unknown;
}

export interface SocketSession<S extends RegisteredSocket = RegisteredSocket> {
  socket: S;
  userId: string;
  user: UserRecord;
  /** The newest socket for this user. Only the active one may send actions. */
  active: boolean;
  /** The table this socket is watching, if any. */
  tableId: string | null;
  /** `null` while spectating — including on a demoted tab watching its own seat. */
  seat: Seat | null;
  limiter: SocketRateLimiter;
  /**
   * Rejected illegal actions this game. `docs/05-realtime-protocol.md` §8: ten of them disconnects
   * the socket and flags the account, because an action that was never in `prompt.options` cannot
   * come from a client that is following the protocol.
   */
  illegalActions: number;
}

export class SocketRegistry<S extends RegisteredSocket = RegisteredSocket> {
  private readonly bySocket = new Map<string, SocketSession<S>>();
  private readonly byUser = new Map<string, string[]>();
  private readonly byTable = new Map<string, Set<string>>();

  get size(): number {
    return this.bySocket.size;
  }

  /**
   * Register a newly authenticated socket and demote the user's older ones.
   *
   * Returns the sessions that were demoted, so the caller can send them `session:demoted` — this
   * class does no emitting of its own, which is what keeps it unit-testable.
   */
  add(socket: S, user: UserRecord): { session: SocketSession<S>; demoted: SocketSession<S>[] } {
    const session: SocketSession<S> = {
      socket,
      userId: user.id,
      user,
      active: true,
      tableId: null,
      seat: null,
      limiter: new SocketRateLimiter(),
      illegalActions: 0,
    };

    const demoted: SocketSession<S>[] = [];
    for (const other of this.forUser(user.id)) {
      if (!other.active) continue;
      other.active = false;
      demoted.push(other);
    }

    this.bySocket.set(socket.id, session);
    this.byUser.set(user.id, [...(this.byUser.get(user.id) ?? []), socket.id]);
    return { session, demoted };
  }

  remove(socketId: string): SocketSession<S> | undefined {
    const session = this.bySocket.get(socketId);
    if (session === undefined) return undefined;

    this.bySocket.delete(socketId);
    const siblings = (this.byUser.get(session.userId) ?? []).filter((id) => id !== socketId);
    if (siblings.length === 0) this.byUser.delete(session.userId);
    else this.byUser.set(session.userId, siblings);

    if (session.tableId !== null) this.leaveTable(socketId);

    // The next-newest surviving tab takes over input. Without this, closing the active tab would
    // leave a user with an open socket that cannot act and no way to fix it but reconnecting.
    const promoted = siblings
      .map((id) => this.bySocket.get(id))
      .filter((entry) => entry !== undefined);
    const newest = promoted.at(-1);
    if (newest !== undefined && !this.forUser(session.userId).some((entry) => entry.active)) {
      newest.active = true;
    }
    return session;
  }

  get(socketId: string): SocketSession<S> | undefined {
    return this.bySocket.get(socketId);
  }

  forUser(userId: string): SocketSession<S>[] {
    return (this.byUser.get(userId) ?? [])
      .map((id) => this.bySocket.get(id))
      .filter((session) => session !== undefined);
  }

  /** The socket a user's input is allowed to arrive on. */
  activeFor(userId: string): SocketSession<S> | undefined {
    return this.forUser(userId).find((session) => session.active);
  }

  /** Whether a user has any live socket — the difference between "left" and "closed a tab". */
  isConnected(userId: string): boolean {
    return this.forUser(userId).length > 0;
  }

  joinTable(socketId: string, tableId: string, seat: Seat | null): void {
    const session = this.bySocket.get(socketId);
    if (session === undefined) return;
    if (session.tableId !== null && session.tableId !== tableId) this.leaveTable(socketId);

    session.tableId = tableId;
    session.seat = seat;
    const members = this.byTable.get(tableId) ?? new Set<string>();
    members.add(socketId);
    this.byTable.set(tableId, members);
  }

  leaveTable(socketId: string): void {
    const session = this.bySocket.get(socketId);
    if (session?.tableId == null) return;
    const members = this.byTable.get(session.tableId);
    members?.delete(socketId);
    if (members !== undefined && members.size === 0) this.byTable.delete(session.tableId);
    session.tableId = null;
    session.seat = null;
  }

  /** Everyone attached to a table: seated, demoted, and spectating. */
  atTable(tableId: string): SocketSession<S>[] {
    return [...(this.byTable.get(tableId) ?? [])]
      .map((id) => this.bySocket.get(id))
      .filter((session) => session !== undefined);
  }

  /** Whether any *live* socket still holds a given seat at a table. */
  seatIsAttended(tableId: string, seat: Seat): boolean {
    return this.atTable(tableId).some((session) => session.seat === seat);
  }

  all(): SocketSession<S>[] {
    return [...this.bySocket.values()];
  }
}
