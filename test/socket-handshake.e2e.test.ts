/**
 * The handshake, end to end.
 *
 * `docs/05-realtime-protocol.md` §1: *"The gateway authenticates in `handleConnection`. Rejected
 * connections are closed with a reason code **before joining any room**."* §10: a protocol
 * mismatch is a hard failure with no compatibility window.
 *
 * M0 covered the version check; M3 adds the half that matters — a socket with no valid access
 * token never gets a `session:hello`.
 */

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { io } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '../src/contracts/protocol.js';
import type { ProtocolError, SessionHelloPayload } from '../src/contracts/protocol.js';
import { MemoryStore } from '../src/infra/mongo/memory-repositories.js';
import { createGuest, once } from './support/client.js';
import type { ClientSocket } from './support/client.js';
import { createTestApp, listen } from './support/test-app.js';

const CONNECT_TIMEOUT = 5_000;

describe('socket handshake (e2e)', () => {
  let app: NestFastifyApplication;
  let url: string;
  let token: string;
  const opened: ClientSocket[] = [];

  function connect(auth: Record<string, unknown>): ClientSocket {
    const socket: ClientSocket = io(url, {
      transports: ['websocket'],
      reconnection: false,
      timeout: CONNECT_TIMEOUT,
      auth,
    });
    opened.push(socket);
    return socket;
  }

  beforeAll(async () => {
    app = await createTestApp({ store: new MemoryStore() });
    url = await listen(app);
    token = (await createGuest(url)).accessToken;
  }, 30_000);

  afterAll(async () => {
    for (const socket of opened) socket.disconnect();
    await app.close();
  });

  it('greets a client with a valid token', async () => {
    const socket = connect({ protocolVersion: PROTOCOL_VERSION, token });
    const hello = await once<SessionHelloPayload>(socket, 'session:hello');

    expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
    // M0 shipped this as `null` with a TODO. The handshake now resolves a real user.
    expect(hello.userId).toMatch(/^[0-9a-f]{24}$/);
    expect(hello.serverTime).toBeTypeOf('number');
    expect(socket.connected).toBe(true);
  });

  it('accepts the version as a string, the way a query parameter arrives', async () => {
    const socket = connect({ protocolVersion: String(PROTOCOL_VERSION), token });
    const hello = await once<SessionHelloPayload>(socket, 'session:hello');
    expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it('closes a client speaking a different protocol', async () => {
    const socket = connect({ protocolVersion: PROTOCOL_VERSION + 1, token });
    const error = await once<ProtocolError>(socket, 'error');

    expect(error.code).toBe('PROTOCOL_MISMATCH');
    await expectDisconnected(socket);
  });

  it('rejects a handshake with no protocol version at all', async () => {
    const socket = connect({ token });
    const error = await once<ProtocolError>(socket, 'error');

    expect(error.code).toBe('BAD_REQUEST');
    await expectDisconnected(socket);
  });

  it('rejects a connection with no token', async () => {
    const socket = connect({ protocolVersion: PROTOCOL_VERSION });
    const error = await once<ProtocolError>(socket, 'error');

    expect(error.code).toBe('UNAUTHENTICATED');
    await expectDisconnected(socket);
  });

  it('rejects a forged token', async () => {
    const socket = connect({ protocolVersion: PROTOCOL_VERSION, token: `${token}tampered` });
    const error = await once<ProtocolError>(socket, 'error');

    expect(error.code).toBe('UNAUTHENTICATED');
    await expectDisconnected(socket);
  });

  it('demotes an older tab when the same user connects again', async () => {
    const first = connect({ protocolVersion: PROTOCOL_VERSION, token });
    await once(first, 'session:hello');

    const demoted = once<{ reason: string }>(first, 'session:demoted');
    const second = connect({ protocolVersion: PROTOCOL_VERSION, token });
    await once(second, 'session:hello');

    // `docs/05-realtime-protocol.md` §1: the newest socket becomes the active one and the older is
    // told so — and stays connected, because it is still a spectator of its own game.
    expect((await demoted).reason).toBe('newer-connection');
    expect(first.connected).toBe(true);
  });
});

function expectDisconnected(socket: ClientSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.disconnected) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error('socket was not disconnected by the server'));
    }, CONNECT_TIMEOUT);
    socket.on('disconnect', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
