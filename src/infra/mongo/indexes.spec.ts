/**
 * The index registry is the migration, so it is worth holding to the document that specifies it.
 *
 * `docs/09-database.md` lists indexes collection by collection and requires that they are created
 * by a checked-in migration rather than by `autoIndex`. These tests assert both halves: the list is
 * complete, and the schemas do not quietly declare indexes of their own behind the migration's back.
 */

import { describe, expect, it } from 'vitest';

import { COLLECTIONS, GAME_EVENTS_TTL_SECONDS, INDEXES } from './indexes.js';
import { MODELS } from './schemas.js';

function namesFor(collection: string): string[] {
  return INDEXES.filter((index) => index.collection === collection).map((index) => index.name);
}

function keysFor(collection: string): string[] {
  return INDEXES.filter((index) => index.collection === collection).map((index) =>
    Object.entries(index.keys)
      .map(([field, direction]) => `${field}:${String(direction)}`)
      .join(','),
  );
}

describe('index registry', () => {
  it('covers every index docs/09-database.md lists', () => {
    expect(keysFor('users')).toEqual(['displayNameLower:1', 'email:1', 'lastSeenAt:-1']);
    expect(keysFor('refreshTokens')).toEqual(['tokenHash:1', 'userId:1', 'expiresAt:1']);
    expect(keysFor('games')).toEqual([
      'players.userId:1,startedAt:-1',
      'status:1,updatedAt:-1',
      'startedAt:-1',
      'status:1,endedAt:-1',
    ]);
    expect(keysFor('gameEvents')).toEqual(['gameId:1,bucket:1', 'createdAt:1']);
    expect(keysFor('playerStats')).toEqual(['userId:1,scope:1,seasonId:1']);
    // Two the doc implies rather than states — both are upsert keys, and an upsert without a
    // unique index can race two rows into existence.
    expect(keysFor('ratings')).toEqual(['userId:1,seasonId:1']);
    expect(keysFor('botProfiles')).toEqual(['key:1']);
  });

  it('marks the unique ones unique', () => {
    const unique = INDEXES.filter((index) => index.options?.unique === true).map(
      (index) => `${index.collection}.${index.name}`,
    );
    expect(unique).toEqual([
      'users.displayNameLower_unique',
      'users.email_unique_registered',
      'refreshTokens.tokenHash_unique',
      'gameEvents.gameId_bucket_unique',
      'playerStats.userId_scope_season_unique',
      'ratings.userId_season_unique',
      'botProfiles.key_unique',
    ]);
  });

  it('indexes email only for accounts that have one', () => {
    const email = INDEXES.find(
      (index) => index.collection === 'users' && index.name.startsWith('email'),
    );
    // `sparse` is not enough: a guest's `email` is present and null, so a sparse unique index still
    // indexes it and the second guest collides. Proven against a real server in `repositories.spec.ts`.
    expect(email?.options?.sparse).toBeUndefined();
    expect(email?.options?.partialFilterExpression).toEqual({ email: { $type: 'string' } });
  });

  it('gives the two collections that expire a TTL, and nothing else', () => {
    const ttl = INDEXES.filter((index) => index.options?.expireAfterSeconds !== undefined);
    expect(
      ttl.map((index) => `${index.collection}:${String(index.options?.expireAfterSeconds)}`),
    ).toEqual(['refreshTokens:0', `gameEvents:${String(GAME_EVENTS_TTL_SECONDS)}`]);
    // Two years, per *"Retention & privacy"*.
    expect(GAME_EVENTS_TTL_SECONDS).toBe(2 * 365 * 24 * 3_600);
  });

  it('names every index, and never twice within a collection', () => {
    for (const collection of COLLECTIONS) {
      const names = namesFor(collection);
      expect(new Set(names).size).toBe(names.length);
    }
    expect(INDEXES.every((index) => index.name.length > 0 && index.why.length > 0)).toBe(true);
  });

  it('leaves index creation entirely to the migration', () => {
    for (const [name, definition] of Object.entries(MODELS)) {
      // *"not by `autoIndex: true` — Mongoose auto-indexing in production is a foot-gun on large
      // collections"*. A schema that declared its own index would create it behind the migration's
      // back, on first use, on whichever instance got there first.
      expect(definition.schema.get('autoIndex'), name).toBe(false);
      expect(definition.schema.indexes(), name).toEqual([]);
    }
  });

  it('uses an explicit collection name for every model', () => {
    const collections = Object.values(MODELS).map((definition) => definition.collection);
    expect(new Set(collections).size).toBe(collections.length);
    // Every collection the registry indexes is one a model actually writes to.
    for (const collection of COLLECTIONS) expect(collections).toContain(collection);
  });
});
