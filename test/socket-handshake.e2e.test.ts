import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '../src/contracts/protocol.js';
import type {
  ClientToServerEvents,
  ProtocolError,
  ServerToClientEvents,
  SessionHelloPayload,
} from '../src/contracts/protocol.js';
import { createTestApp, listen } from './support/test-app.js';

type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const CONNECT_TIMEOUT = 5_000;

describe('socket handshake (e2e)', () => {
  let app: NestFastifyApplication;
  let url: string;
  const opened: ClientSocket[] = [];

  function connect(protocolVersion: unknown): ClientSocket {
    const socket: ClientSocket = io(url, {
      transports: ['websocket'],
      reconnection: false,
      timeout: CONNECT_TIMEOUT,
      auth: protocolVersion === undefined ? {} : { protocolVersion },
    });
    opened.push(socket);
    return socket;
  }

  function once<T>(socket: ClientSocket, event: 'session:hello' | 'error'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for "${event}"`));
      }, CONNECT_TIMEOUT);
      socket.on(event as 'error', (payload: unknown) => {
        clearTimeout(timer);
        resolve(payload as T);
      });
      socket.on('connect_error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  beforeAll(async () => {
    app = await createTestApp();
    url = await listen(app);
  }, 30_000);

  afterAll(async () => {
    for (const socket of opened) socket.disconnect();
    await app.close();
  });

  it('greets a client speaking the current protocol', async () => {
    const socket = connect(PROTOCOL_VERSION);
    const hello = await once<SessionHelloPayload>(socket, 'session:hello');

    expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(hello.userId).toBeNull();
    expect(hello.serverTime).toBeTypeOf('number');
    expect(socket.connected).toBe(true);
  });

  it('accepts the version as a string, the way a query parameter arrives', async () => {
    const socket = connect(String(PROTOCOL_VERSION));
    const hello = await once<SessionHelloPayload>(socket, 'session:hello');
    expect(hello.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it('closes a client speaking a different protocol', async () => {
    const socket = connect(PROTOCOL_VERSION + 1);
    const error = await once<ProtocolError>(socket, 'error');

    expect(error.code).toBe('PROTOCOL_MISMATCH');
    await expectDisconnected(socket);
  });

  it('rejects a handshake with no protocol version at all', async () => {
    const socket = connect(undefined);
    const error = await once<ProtocolError>(socket, 'error');

    expect(error.code).toBe('BAD_REQUEST');
    await expectDisconnected(socket);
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
