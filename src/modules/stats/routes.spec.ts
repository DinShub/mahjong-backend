/**
 * The controller and `STATS_ROUTES` describe the same paths. This is what says so.
 *
 * `contracts/stats.ts` exports the route paths so *"the client never spells one out"*, which only
 * helps if the two agree — and until this file they were two independent spellings of the same
 * five strings. Renaming `@Get('users/:id/games')` would have left `STATS_ROUTES.games()` pointing
 * at a 404, on the far side of a repository boundary, with nothing failing on either side.
 *
 * The paths are read back out of Nest's own metadata rather than from a list retyped here, because
 * a list retyped here would be a third spelling.
 */

import { PATH_METADATA } from '@nestjs/common/constants.js';
import { describe, expect, it } from 'vitest';

import { ME, STATS_ROUTES } from '@contracts/stats.js';

import { StatsController } from './stats.controller.js';

type Handler = keyof StatsController;

/**
 * The path Nest will mount a handler at, with a leading slash so it matches the contract's form.
 *
 * Read off the property *descriptor* rather than off `prototype[handler]`: `@Get` stores its
 * metadata on the method object, and reaching it through a member access would be an unbound method
 * reference — which is a lint error, and rightly so, because nothing here intends to call it.
 */
function routeOf(handler: Handler): string {
  const descriptor = Object.getOwnPropertyDescriptor(StatsController.prototype, handler);
  const target: unknown = descriptor?.value;
  expect(typeof target, `${String(handler)} is not a method on the controller`).toBe('function');
  const path = Reflect.getMetadata(PATH_METADATA, target as object) as unknown;
  expect(typeof path, `${String(handler)} has no @Get path`).toBe('string');
  return `/${String(path).replace(/^\//, '')}`;
}

/**
 * `STATS_ROUTES` builders take an id; the controller declares a parameter placeholder. Feeding the
 * builder the placeholder is what makes the two directly comparable.
 */
const ID = ':id';
const GAME_ID = ':gameId';

describe('the declared routes match the contract', () => {
  it('mounts /stats/me where the contract says', () => {
    expect(routeOf('me')).toBe(STATS_ROUTES.me);
  });

  it('mounts the profile, history and replay routes where the contract says', () => {
    expect(routeOf('profile')).toBe(STATS_ROUTES.profile(ID));
    expect(routeOf('games')).toBe(STATS_ROUTES.games(ID));
    expect(routeOf('replay')).toBe(STATS_ROUTES.replay(GAME_ID));
    expect(routeOf('download')).toBe(STATS_ROUTES.replayDownload(GAME_ID));
  });

  it('builds a real path from a real id', () => {
    const userId = '65a1b2c3d4e5f60718293a4c';
    const gameId = '65a1b2c3d4e5f60718293a4b';
    expect(STATS_ROUTES.profile(userId)).toBe(`/users/${userId}/profile`);
    expect(STATS_ROUTES.games(userId)).toBe(`/users/${userId}/games`);
    expect(STATS_ROUTES.replay(gameId)).toBe(`/replays/${gameId}`);
    expect(STATS_ROUTES.replayDownload(gameId)).toBe(`/replays/${gameId}/download`);
  });

  it('accepts the literal `me` wherever a user id goes', () => {
    // The controller resolves `me` from the bearer token, so the client builds the same URL for
    // "my profile" as for anyone else's. If the two ever disagreed this is where it would show.
    expect(STATS_ROUTES.profile(ME)).toBe('/users/me/profile');
    expect(STATS_ROUTES.games(ME)).toBe('/users/me/games');
  });

  it('makes the download route a suffix of the replay route', () => {
    // Not decoration: they are the same body, and a client that has one can derive the other.
    expect(STATS_ROUTES.replayDownload(GAME_ID)).toBe(`${STATS_ROUTES.replay(GAME_ID)}/download`);
  });
});
