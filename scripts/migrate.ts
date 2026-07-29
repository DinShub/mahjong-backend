/**
 * Index migration and reference-data seeding.
 *
 * `docs/09-database.md`: *"Every index above is created via a migration script checked into the
 * backend repo, not by `autoIndex: true` — Mongoose auto-indexing in production is a foot-gun on
 * large collections."*
 *
 * ```
 * npm run migrate              # create every index in indexes.ts, seed botProfiles
 * npm run migrate -- --check   # report drift and exit 1; creates nothing
 * npm run migrate -- --drop-extra
 * ```
 *
 * `--check` is what CI and a deploy gate run: it says which indexes are missing and which exist
 * that the code no longer declares, without touching the database. Dropping is opt-in because an
 * index this build does not know about may belong to a build that is still running.
 *
 * Creation is `background`-safe by default in MongoDB 4.2+, so this is safe to run against a live
 * cluster; it is idempotent, and running it twice is a no-op.
 */

import mongoose from 'mongoose';

import { loadConfig } from '../src/infra/config/app-config.js';
import { INDEXES } from '../src/infra/mongo/indexes.js';
import type { IndexSpec } from '../src/infra/mongo/indexes.js';
import { MongoBotProfilesRepository } from '../src/infra/mongo/mongo-repositories.js';
import { BOT_PROFILES } from '../src/modules/bots/profiles.js';

interface ExistingIndex {
  name: string;
  key: Record<string, number>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown>;
  expireAfterSeconds?: number;
}

function describe(spec: IndexSpec): string {
  const keys = Object.entries(spec.keys)
    .map(([field, direction]) => `${field}:${String(direction)}`)
    .join(', ');
  const flags = [
    spec.options?.unique === true ? 'unique' : null,
    spec.options?.sparse === true ? 'sparse' : null,
    spec.options?.partialFilterExpression === undefined ? null : 'partial',
    spec.options?.expireAfterSeconds === undefined
      ? null
      : `ttl=${String(spec.options.expireAfterSeconds)}s`,
  ].filter((flag) => flag !== null);
  return `${spec.collection}.${spec.name} {${keys}}${flags.length > 0 ? ` [${flags.join(', ')}]` : ''}`;
}

/** Whether an existing index already satisfies a spec — same keys, same options. */
function matches(spec: IndexSpec, existing: ExistingIndex): boolean {
  const specKeys = Object.entries(spec.keys);
  const existingKeys = Object.entries(existing.key);
  if (specKeys.length !== existingKeys.length) return false;
  for (const [index, [field, direction]] of specKeys.entries()) {
    const [otherField, otherDirection] = existingKeys[index]!;
    if (field !== otherField || direction !== otherDirection) return false;
  }
  return (
    (spec.options?.unique ?? false) === (existing.unique ?? false) &&
    (spec.options?.sparse ?? false) === (existing.sparse ?? false) &&
    JSON.stringify(spec.options?.partialFilterExpression ?? null) ===
      JSON.stringify(existing.partialFilterExpression ?? null) &&
    spec.options?.expireAfterSeconds === existing.expireAfterSeconds
  );
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check');
  const dropExtra = process.argv.includes('--drop-extra');
  const config = loadConfig(process.env);

  const connection = mongoose.createConnection();
  await connection.openUri(config.mongo.uri, {
    dbName: config.mongo.dbName,
    serverSelectionTimeoutMS: 10_000,
  });
  const db = connection.db;
  if (db === undefined) throw new Error('connected but no database handle');

  console.log(`migrating ${config.mongo.dbName} (${checkOnly ? 'check' : 'apply'})`);

  const missing: IndexSpec[] = [];
  const wrong: string[] = [];
  const extra: { collection: string; name: string }[] = [];

  const collections = [...new Set(INDEXES.map((spec) => spec.collection))];
  for (const collection of collections) {
    const specs = INDEXES.filter((spec) => spec.collection === collection);
    let existing: ExistingIndex[] = [];
    try {
      existing = (await db.collection(collection).indexes()) as ExistingIndex[];
    } catch {
      // A collection with no documents and no indexes does not exist yet; every spec is missing.
      existing = [];
    }

    for (const spec of specs) {
      const byName = existing.find((index) => index.name === spec.name);
      if (byName === undefined) {
        missing.push(spec);
        continue;
      }
      if (!matches(spec, byName)) wrong.push(describe(spec));
    }

    for (const index of existing) {
      if (index.name === '_id_') continue;
      if (specs.some((spec) => spec.name === index.name)) continue;
      extra.push({ collection, name: index.name });
    }
  }

  for (const spec of missing) console.log(`  missing  ${describe(spec)}`);
  for (const description of wrong) console.log(`  MISMATCH ${description}`);
  for (const index of extra) console.log(`  extra    ${index.collection}.${index.name}`);

  if (checkOnly) {
    const drift = missing.length + wrong.length + extra.length;
    console.log(
      drift === 0
        ? `up to date: ${String(INDEXES.length)} indexes across ${String(collections.length)} collections`
        : `${String(drift)} difference(s)`,
    );
    await connection.close();
    process.exitCode = drift === 0 ? 0 : 1;
    return;
  }

  for (const spec of missing) {
    await db.collection(spec.collection).createIndex(spec.keys, {
      name: spec.name,
      ...(spec.options?.unique === true ? { unique: true } : {}),
      ...(spec.options?.sparse === true ? { sparse: true } : {}),
      ...(spec.options?.partialFilterExpression === undefined
        ? {}
        : { partialFilterExpression: spec.options.partialFilterExpression }),
      ...(spec.options?.expireAfterSeconds === undefined
        ? {}
        : { expireAfterSeconds: spec.options.expireAfterSeconds }),
    });
    console.log(`  created  ${describe(spec)}`);
  }

  // An index whose *options* changed cannot be altered in place; it has to go and come back.
  // Only ever done on an explicit run, never on `--check`.
  for (const description of wrong) {
    console.log(`  ! ${description} exists with different options — drop it by hand and re-run`);
  }

  if (dropExtra) {
    for (const index of extra) {
      await db.collection(index.collection).dropIndex(index.name);
      console.log(`  dropped  ${index.collection}.${index.name}`);
    }
  } else if (extra.length > 0) {
    console.log('  (pass --drop-extra to remove the indexes listed above)');
  }

  // `botProfiles` is reference data, not schema, but it is seeded here for the same reason: it has
  // to exist before the first table is created, and `params` an operator has changed is preserved.
  await new MongoBotProfilesRepository(connection).seed(
    BOT_PROFILES.map((profile) => ({ ...profile, params: { ...profile.params } })),
  );
  console.log(`  seeded   ${String(BOT_PROFILES.length)} bot profiles`);

  await connection.close();
  console.log('done');
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
