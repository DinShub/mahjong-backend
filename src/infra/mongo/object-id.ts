/**
 * ObjectId generation, without a driver.
 *
 * `docs/09-database.md`: *"All ids are `ObjectId` except `gameId`/`tableId`, which are also
 * `ObjectId` but exposed as hex strings on the wire."* Domain records therefore carry hex strings
 * and the repositories convert at their own boundary — which is the rule that keeps Mongoose types
 * out of the services.
 *
 * The generator follows the ObjectId spec (4-byte big-endian seconds, 5-byte per-process random,
 * 3-byte counter) so ids stay roughly ordered by creation time and sort the way Mongo's own do.
 * It is here rather than borrowed from `bson` so the in-memory repositories — which the whole test
 * suite runs against — need no database driver at all.
 */

import { randomBytes } from 'node:crypto';

const PROCESS_RANDOM = randomBytes(5);
const COUNTER_MAX = 0x1000000;

let counter = randomBytes(3).readUIntBE(0, 3);

/** A fresh 24-character hex ObjectId. */
export function newObjectId(now: () => number = Date.now): string {
  const buffer = Buffer.allocUnsafe(12);
  buffer.writeUInt32BE(Math.floor(now() / 1000), 0);
  PROCESS_RANDOM.copy(buffer, 4);
  counter = (counter + 1) % COUNTER_MAX;
  buffer.writeUIntBE(counter, 9, 3);
  return buffer.toString('hex');
}

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/;

export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && OBJECT_ID_PATTERN.test(value);
}

/** The creation time encoded in an id. Used by the guest reaper's age check in tests. */
export function objectIdTimestamp(id: string): Date {
  return new Date(Number.parseInt(id.slice(0, 8), 16) * 1000);
}
