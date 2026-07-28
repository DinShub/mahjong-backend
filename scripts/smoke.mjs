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
 * answers `/health`, reports `not-ready`, and completes a real socket handshake.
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

function handshake(protocolVersion) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 5000,
      auth: { protocolVersion },
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('no session:hello within 5s'));
    }, 5000);
    socket.on('session:hello', (payload) => {
      clearTimeout(timer);
      socket.disconnect();
      resolve(payload);
    });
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

const hello = await handshake(health.protocolVersion).catch((error) =>
  fail(`handshake: ${error.message}`),
);
if (hello.protocolVersion !== health.protocolVersion) {
  fail(`handshake returned protocol ${hello.protocolVersion}`);
}
console.log('smoke: socket handshake completed, session:hello received');

child.kill();
console.log('smoke: ok');
