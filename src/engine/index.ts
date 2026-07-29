/**
 * The game engine's public surface.
 *
 * Spec: `docs/04-game-engine.md`.
 *
 * Pure, synchronous, deterministic. Nothing in here imports NestJS, Mongo, sockets or the clock —
 * the `Table` actor supplies the wall clock and the gateway supplies the wire types. Callers should
 * import from this barrel rather than reaching into the modules, so the internals stay free to move.
 */

export * from './tiles.js';
export * from './meld.js';
export * from './notation.js';
export * from './rng.js';
export * from './wall.js';

export * from './parse/counts.js';
export * from './parse/shanten.js';
export * from './parse/decompose.js';
export * from './parse/waits.js';

export * from './score/context.js';
export * from './score/points.js';
export * from './score/fu.js';
export * from './score/yaku.js';
export * from './score/score.js';

export * from './state.js';
export * from './legal.js';
export * from './apply.js';
export * from './project.js';
export * from './view.js';
