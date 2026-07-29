/**
 * Test support for the storage layer.
 *
 * The repository contract suite runs twice: against `memory-repositories.ts`, always, and against
 * a real `mongod`, when one is reachable. The second run is what stops the first from being a test
 * of a fiction — but it must not be a hard requirement, because the in-memory store exists
 * precisely so the rest of the suite needs no database.
 *
 * Set `MONGODB_TEST_URI` to point somewhere other than a local server. CI starts a single-node
 * replica set so the transactional path in `finalise()` is covered too; a developer's standalone
 * `mongod` exercises the documented non-transactional fallback instead, and the suite says which
 * one it ran.
 */

import mongoose from 'mongoose';
import type { Connection } from 'mongoose';

import { supportsTransactions } from './mongo-repositories.js';

export const TEST_MONGO_URI =
  process.env['MONGODB_TEST_URI'] ?? 'mongodb://127.0.0.1:27017/?directConnection=true';

export interface TestMongo {
  connection: Connection;
  transactional: boolean;
  close: () => Promise<void>;
}

/**
 * Open a connection to a throwaway database, or return `null` when no server answers.
 *
 * The timeout is short on purpose: a suite that pauses for thirty seconds to discover there is no
 * database is a suite people stop running.
 */
export async function openTestMongo(name: string, timeoutMs = 1_500): Promise<TestMongo | null> {
  const dbName = `mahjong_test_${name}_${Date.now().toString(36)}`;
  const connection = mongoose.createConnection();
  // A failed `openUri` still leaves listeners on the connection; without this an unreachable
  // server logs an unhandled 'error' event and the suite reports a failure it did not have.
  connection.on('error', () => undefined);
  try {
    await connection.openUri(TEST_MONGO_URI, {
      dbName,
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: timeoutMs,
    });
  } catch {
    await connection.close().catch(() => undefined);
    return null;
  }

  return {
    connection,
    transactional: await supportsTransactions(connection),
    close: async () => {
      await connection.dropDatabase().catch(() => undefined);
      await connection.close();
    },
  };
}
