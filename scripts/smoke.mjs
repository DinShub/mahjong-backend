/**
 * Boot smoke test — runs the *built* `dist/main.js` under real Node ESM.
 *
 *   npm run build && npm run smoke
 *
 * The unit and e2e suites run through vitest's transpiler, which is more forgiving about
 * CommonJS/ESM interop than Node is. This script is what catches "named export not found"
 * failures that only appear in production, so CI runs it after the build.
 *
 * It also asserts the M0 acceptance criterion end to end: the process starts without a database,
 * answers `/health` and reports `not-ready`.
 *
 * The socket check changed in M3. There is no database here, so no account can be created and no
 * access token issued — and since M3 the gateway *"authenticates in `handleConnection`"* and closes
 * anything else *"before joining any room"* (`docs/05-realtime-protocol.md` §1). So the assertion
 * is now that an unauthenticated socket is refused with `UNAUTHENTICATED`, and a version mismatch
 * with `PROTOCOL_MISMATCH`. Both still exercise the whole socket stack under real Node ESM, which
 * is what this script exists for; the authenticated path is covered by `test/*.e2e.test.ts`.
 */

import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import { io } from 'socket.io-client';

const PORT = Number(process.env.SMOKE_PORT ?? 3999);
const BASE = `http://127.0.0.1:${PORT}`;
const BOOT_TIMEOUT_MS = 30_000;

const env = {
  ...process.env,
  NODE_ENV: 'test',
  PORT: String(PORT),
  // Deliberately unreachable: the process must come up regardless.
  MONGODB_URI: 'mongodb://127.0.0.1:1/mahjong-smoke',
  MONGODB_DB: 'mahjong_smoke',
  JWT_ACCESS_SECRET: 'smoke-access-secret-smoke-access-secret',
  JWT_REFRESH_SECRET: 'smoke-refresh-secret-smoke-refresh-secret',
  CORS_ORIGINS: 'http://localhost:4200',
  SOCKET_ORIGINS: 'http://localhost:4200',
  LOG_LEVEL: 'warn',
  LOG_PRETTY: 'false',
};

const child = spawn(process.execPath, ['--enable-source-maps', 'dist/main.js'], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
child.stdout.on('data', (chunk) => (output += chunk));
child.stderr.on('data', (chunk) => (output += chunk));

let exited = null;
child.on('exit', (code) => (exited = code));

function fail(message) {
  console.error(`\nsmoke: ${message}\n\n--- server output ---\n${output.trim()}\n`);
  child.kill();
  process.exit(1);
}

async function waitForHealth() {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited !== null) fail(`server exited with code ${exited} before becoming healthy`);
    try {
      const response = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return await response.json();
    } catch {
      // not up yet
    }
    await delay(250);
  }
  fail(`server did not answer ${BASE}/health within ${BOOT_TIMEOUT_MS}ms`);
}

/** Connect and resolve with whatever the server says first: `session:hello` or `error`. */
function handshake(auth) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
      auth,
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('no answer within 5s'));
    }, 5000);
    const settle = (kind) => (payload) => {
      clearTimeout(timer);
      socket.disconnect();
      resolve({ kind, payload });
    };
    socket.on('session:hello', settle('hello'));
    socket.on('error', settle('error'));
    socket.on('connect_error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

const health = await waitForHealth();
if (health.status !== 'ok') fail(`unexpected /health payload: ${JSON.stringify(health)}`);
console.log(`smoke: /health ok (protocol v${health.protocolVersion})`);

const ready = await fetch(`${BASE}/health/ready`);
if (ready.status !== 503)
  fail(`expected 503 from /health/ready without a database, got ${ready.status}`);
console.log('smoke: /health/ready reports not-ready without a database, as designed');

const anonymous = await handshake({ protocolVersion: health.protocolVersion }).catch((error) =>
  fail(`handshake: ${error.message}`),
);
if (anonymous.kind !== 'error' || anonymous.payload.code !== 'UNAUTHENTICATED') {
  fail(`expected UNAUTHENTICATED for a tokenless socket, got ${JSON.stringify(anonymous)}`);
}
console.log('smoke: socket rejects an unauthenticated handshake');

const mismatched = await handshake({
  protocolVersion: health.protocolVersion + 1,
  token: 'not-a-real-token',
}).catch((error) => fail(`handshake: ${error.message}`));
if (mismatched.kind !== 'error' || mismatched.payload.code !== 'PROTOCOL_MISMATCH') {
  fail(`expected PROTOCOL_MISMATCH, got ${JSON.stringify(mismatched)}`);
}
// The version is checked before the token, so a client on the wrong protocol is told *that*
// rather than being sent away to fix an authentication problem it does not have.
console.log('smoke: socket rejects a protocol mismatch ahead of the token check');

child.kill();
console.log('smoke: ok');
