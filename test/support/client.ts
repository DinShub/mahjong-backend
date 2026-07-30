/**
 * A test client that talks to the server the way the real one will.
 *
 * `docs/06-backend.md` §6: *"E2E | Real socket clients (4 of them) playing a full scripted hanchan
 * against a running app"*, and *"The E2E harness is worth building early — a '4 bot clients play
 * 100 hanchans through the real socket stack' test catches integration bugs that no unit test
 * will."*
 *
 * Two properties make it a real client rather than a puppet:
 *
 * - **It gets its token over HTTP**, from `POST /auth/guest`, and puts it in the handshake. Nothing
 *   here reaches into the server for a user id.
 * - **It computes nothing.** It answers the prompt it was given, choosing among `prompt.options`
 *   and nothing else — which is `docs/05-realtime-protocol.md` §5's *"The client MUST NOT compute
 *   legality itself"*, tested by construction rather than asserted.
 */

import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';

import { PROTOCOL_VERSION } from '../../src/contracts/protocol.js';
import type {
  Ack,
  ClientToServerEvents,
  GameEndedPayload,
  PlayerAfkPayload,
  ProtocolError,
  ServerToClientEvents,
} from '../../src/contracts/protocol.js';
import type { Action, GameEvent } from '../../src/contracts/actions.js';
import type { PlayerView, Prompt, TableState } from '../../src/contracts/views.js';
import type { AuthResponse } from '../../src/contracts/auth.js';

export type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export const DEFAULT_TIMEOUT = 10_000;

/** Create a guest account over HTTP and return its tokens. */
export async function createGuest(baseUrl: string): Promise<AuthResponse> {
  const response = await fetch(`${baseUrl}/auth/guest`, { method: 'POST' });
  if (!response.ok) throw new Error(`guest creation failed: ${String(response.status)}`);
  return (await response.json()) as AuthResponse;
}

export interface TestClientOptions {
  /** Answer prompts automatically. Off for tests that want to drive the timing themselves. */
  autoplay?: boolean;
  /** Pick among the options the server offered. Defaults to "the first one that is not a pass". */
  choose?: (prompt: Prompt, view: PlayerView | null) => Action;
  /**
   * Minimum gap between this client's own actions.
   *
   * `docs/05-realtime-protocol.md` §8 caps `game:action` at 20/s per socket with a burst of 40,
   * and *"anything above is a bug or an attack"* — so a socket that exceeds it is closed. An
   * autoplaying test client answers in under a millisecond, which is not a rate any human produces
   * and not one the server should accept, so it paces itself instead. 55 ms is one action every
   * 18 per second: comfortably inside the limit, and still twenty times faster than a person.
   *
   * The first version of this test had no gap, and all four clients were disconnected mid-game.
   * That was the limiter working.
   */
  minActionGapMs?: number;
}

const DEFAULT_ACTION_GAP_MS = 55;

/**
 * One connected player.
 *
 * Records everything it is sent, so a test can assert on ordering, `seq` gaps and redaction after
 * the fact rather than racing the socket.
 */
export class TestClient {
  readonly events: { seq: number; payload: GameEvent }[] = [];
  readonly prompts: Prompt[] = [];
  readonly snapshots: { seq: number; view: PlayerView }[] = [];
  readonly tableStates: TableState[] = [];
  readonly errors: ProtocolError[] = [];
  readonly cancellations: { promptId: string; reason: string }[] = [];
  /** Seats that went to a bot, and whether they came back — `player:afk`. */
  readonly afk: PlayerAfkPayload[] = [];
  ended: GameEndedPayload | null = null;
  demoted = false;
  activeTableId: string | null = null;
  lastView: PlayerView | null = null;
  /** The earliest moment this client may send its next action. */
  private nextActionAt = 0;

  private constructor(
    readonly socket: ClientSocket,
    readonly auth: AuthResponse,
    private readonly options: TestClientOptions,
  ) {}

  static async connect(baseUrl: string, options: TestClientOptions = {}): Promise<TestClient> {
    const auth = await createGuest(baseUrl);
    const socket: ClientSocket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      timeout: DEFAULT_TIMEOUT,
      auth: { protocolVersion: PROTOCOL_VERSION, token: auth.accessToken },
    });
    const client = new TestClient(socket, auth, options);
    client.listen();
    await once(socket, 'session:hello');
    return client;
  }

  /** Reconnect as the *same* user — a new socket with the same token. */
  static async reconnect(
    baseUrl: string,
    auth: AuthResponse,
    options: TestClientOptions = {},
  ): Promise<TestClient> {
    const socket: ClientSocket = io(baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      timeout: DEFAULT_TIMEOUT,
      auth: { protocolVersion: PROTOCOL_VERSION, token: auth.accessToken },
    });
    const client = new TestClient(socket, auth, options);
    client.listen();
    await once(socket, 'session:hello');
    return client;
  }

  get userId(): string {
    return this.auth.user.id;
  }

  /** Send a client→server event and wait for its acknowledgement. */
  emit<T>(event: keyof ClientToServerEvents, payload: unknown): Promise<Ack<T>> {
    return new Promise<Ack<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`no ack for ${event}`));
      }, DEFAULT_TIMEOUT);
      (this.socket.emit as (name: string, body: unknown, ack: (result: Ack<T>) => void) => void)(
        event,
        payload,
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
      );
    });
  }

  /** Answer the outstanding prompt with a chosen option. */
  async act(tableId: string, prompt: Prompt, action?: Action): Promise<Ack> {
    return this.emit('game:action', {
      tableId,
      promptId: prompt.promptId,
      action: action ?? this.pick(prompt),
    });
  }

  disconnect(): void {
    this.socket.disconnect();
  }

  /** The seq numbers this client saw, in arrival order. */
  get seqs(): number[] {
    return this.events.map((entry) => entry.seq);
  }

  private pick(prompt: Prompt): Action {
    if (this.options.choose !== undefined) return this.options.choose(prompt, this.lastView);
    // Prefer to keep playing rather than to pass, so a scripted game actually finishes; a discard
    // is always offered on a turn and a pass is always offered in a window.
    return (
      prompt.options.find((option) => option.type === 'discard') ??
      prompt.options.find((option) => option.type === 'pass') ??
      prompt.options[0]!
    );
  }

  private listen(): void {
    this.socket.on('game:event', (message) => {
      this.events.push({ seq: message.seq, payload: message.payload });
    });
    this.socket.on('game:snapshot', (message) => {
      this.snapshots.push(message);
      this.lastView = message.view;
    });
    this.socket.on('table:state', (state) => {
      this.tableStates.push(state);
    });
    this.socket.on('game:ended', (payload) => {
      this.ended = payload;
    });
    this.socket.on('error', (payload) => {
      this.errors.push(payload);
    });
    this.socket.on('session:demoted', () => {
      this.demoted = true;
    });
    this.socket.on('user:activeTable', (payload) => {
      this.activeTableId = payload.tableId;
    });
    this.socket.on('game:promptCancelled', (payload) => {
      this.cancellations.push(payload);
    });
    this.socket.on('player:afk', (payload) => {
      this.afk.push(payload);
    });
    this.socket.on('game:prompt', (prompt) => {
      this.prompts.push(prompt);
      if (this.options.autoplay !== true) return;
      const tableId = this.activeTableId;
      if (tableId === null) return;

      const gap = this.options.minActionGapMs ?? DEFAULT_ACTION_GAP_MS;
      const delay = Math.max(0, this.nextActionAt - Date.now());
      this.nextActionAt = Date.now() + delay + gap;
      // Fire and forget, exactly as a UI would on a button press.
      setTimeout(() => {
        void this.act(tableId, prompt).catch(() => undefined);
      }, delay);
    });
  }
}

export function once<T>(socket: ClientSocket, event: keyof ServerToClientEvents): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out waiting for "${event}"`));
    }, DEFAULT_TIMEOUT);
    socket.once(event as 'error', (payload: unknown) => {
      clearTimeout(timer);
      resolve(payload as T);
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Poll until `predicate` holds, or fail with `label`. */
export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = DEFAULT_TIMEOUT,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}
