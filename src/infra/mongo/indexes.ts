/**
 * Every index, in one list.
 *
 * Spec: `docs/09-database.md` — each `Indexes:` line of each collection, plus the two the doc
 * implies rather than states (marked below).
 *
 * *"Every index above is created via a migration script checked into the backend repo, not by
 * `autoIndex: true` — Mongoose auto-indexing in production is a foot-gun on large collections."*
 * So the schemas declare **no** indexes and `autoIndex` is off everywhere; `scripts/migrate.ts`
 * reads this list, and `indexes.spec.ts` reads it too, which is how "the migration covers every
 * documented index" is a test rather than a review comment.
 */

export interface IndexSpec {
  collection: string;
  /** Mongo index name. Explicit so a rename is a deliberate migration, not an accident of key order. */
  name: string;
  keys: Record<string, 1 | -1>;
  options?: {
    unique?: boolean;
    sparse?: boolean;
    /** Index only the documents matching this filter. */
    partialFilterExpression?: Record<string, unknown>;
    expireAfterSeconds?: number;
  };
  /** Why it exists — read by anyone deciding whether a query can be served. */
  why: string;
}

/** `gameEvents` TTL: two years, per `docs/09-database.md` → *"Retention & privacy"*. */
export const GAME_EVENTS_TTL_SECONDS = 63_072_000;

/**
 * Annotated rather than inferred: with a contextual type each entry is checked against
 * {@link IndexSpec} on its own, instead of TypeScript widening fourteen differently-keyed literals
 * into a union that no `Record<string, 1 | -1>` can satisfy.
 */
const SPECS: IndexSpec[] = [
  {
    collection: 'users',
    name: 'displayNameLower_unique',
    keys: { displayNameLower: 1 },
    options: { unique: true },
    why: 'Display names are unique per case-folded form; this is the index that enforces it.',
  },
  {
    // `docs/09-database.md` says `{ email: 1 } unique sparse`. **Sparse is not enough**, and the
    // repository contract test proves it against a real server: sparse skips documents where the
    // field is *missing*, but a guest's `email` is present and `null`, so the second guest created
    // collides with `E11000 … dup key: { email: null }`. A partial index on "email is a string"
    // indexes exactly the registered accounts, which is what the doc meant.
    collection: 'users',
    name: 'email_unique_registered',
    keys: { email: 1 },
    options: { unique: true, partialFilterExpression: { email: { $type: 'string' } } },
    why: 'Login by email, unique across registered accounts; guests hold a null and are not indexed.',
  },
  {
    collection: 'users',
    name: 'lastSeenAt',
    keys: { lastSeenAt: -1 },
    why: 'The guest reaper scans by inactivity.',
  },
  {
    collection: 'refreshTokens',
    name: 'tokenHash_unique',
    keys: { tokenHash: 1 },
    options: { unique: true },
    why: 'Every refresh looks a token up by hash; unique so a hash collision surfaces as a write error.',
  },
  {
    collection: 'refreshTokens',
    name: 'userId',
    keys: { userId: 1 },
    why: 'Logout-everywhere and password change revoke a whole user at once.',
  },
  {
    collection: 'refreshTokens',
    name: 'expiresAt_ttl',
    keys: { expiresAt: 1 },
    options: { expireAfterSeconds: 0 },
    why: 'TTL — expired tokens delete themselves rather than accumulating for sixty days at a time.',
  },
  {
    collection: 'games',
    name: 'playerUserId_startedAt',
    keys: { 'players.userId': 1, startedAt: -1 },
    why: "A user's game history — the hottest query in the collection.",
  },
  {
    collection: 'games',
    name: 'status_updatedAt',
    keys: { status: 1, updatedAt: -1 },
    why: 'Crash recovery: in_progress games touched within the last 24 h.',
  },
  {
    collection: 'games',
    name: 'startedAt',
    keys: { startedAt: -1 },
    why: 'Global recency listings.',
  },
  {
    collection: 'games',
    name: 'status_endedAt',
    keys: { status: 1, endedAt: -1 },
    why: 'Finished-game listings, and the replay endpoint’s status check.',
  },
  {
    collection: 'gameEvents',
    name: 'gameId_bucket_unique',
    keys: { gameId: 1, bucket: 1 },
    options: { unique: true },
    why: 'Buckets are read in order and appended to by (gameId, bucket); unique makes a duplicated bucket impossible.',
  },
  {
    collection: 'gameEvents',
    name: 'createdAt_ttl',
    keys: { createdAt: 1 },
    options: { expireAfterSeconds: GAME_EVENTS_TTL_SECONDS },
    why: 'Two-year retention on the event log.',
  },
  {
    collection: 'playerStats',
    name: 'userId_scope_season_unique',
    keys: { userId: 1, scope: 1, seasonId: 1 },
    options: { unique: true },
    why: 'One row per user per scope; the unique key is what makes the game-end upsert safe.',
  },
  {
    // [M3 addition] `docs/09-database.md` gives `ratings` no index list, but the game-end
    // transaction upserts by (userId, seasonId) and an upsert without a unique index can race two
    // rows into existence.
    collection: 'ratings',
    name: 'userId_season_unique',
    keys: { userId: 1, seasonId: 1 },
    options: { unique: true },
    why: 'One rating row per user per season; the upsert key.',
  },
  {
    // [M3 addition] same reasoning: the seeder upserts by `key`.
    collection: 'botProfiles',
    name: 'key_unique',
    keys: { key: 1 },
    options: { unique: true },
    why: 'Profiles are addressed by key, and the seeder upserts by it.',
  },
];

export const INDEXES: readonly IndexSpec[] = Object.freeze(SPECS);

/** The collections the migration touches. */
export const COLLECTIONS: readonly string[] = Object.freeze([
  ...new Set(INDEXES.map((index) => index.collection)),
]);
