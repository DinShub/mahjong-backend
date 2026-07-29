/**
 * Compact hand notation for fixtures and tests.
 *
 * Spec: `docs/04-game-engine.md` §6.
 *
 * ```
 * "123m456p789s11z22z"          13 concealed tiles
 * "0m"                          the red 5m
 * "123m456p789s11z22z +2z"      winning tile appended after '+'
 * "123m 456p 789s 11z [222z]"   square brackets = an open meld
 * "1111m <2222z>"               angle brackets = an ankan
 * "[chi:456p@3]"                explicit meld type and source seat
 * "[4*56p]"                     '*' marks which tile was called
 * ```
 *
 * Keeping fixtures readable is not cosmetic: a fu test is unreviewable as an array of ints.
 *
 * Physical copies are allocated left to right. `0m`/`0p`/`0s` demand the red instance; a plain `5`
 * takes an ordinary copy and falls back to the red one only when all three ordinary copies are
 * already spoken for — which is the only physically possible reading of `5555m`.
 */

import { COPIES_PER_KIND, isHonorKind, isTileStr, tileStrToKind } from '@contracts/tiles.js';
import type { MeldType, Seat } from '@contracts/actions.js';
import type { TileId, TileStr } from '@contracts/tiles.js';

import { redCopyOf, sortTiles } from './tiles.js';
import type { Meld } from './meld.js';

export interface ParsedHand {
  /** Concealed tiles, ascending, **excluding** the winning tile. */
  concealed: TileId[];
  /** The same tiles in the order they were written — what a wall or draw sequence needs. */
  sequence: TileId[];
  melds: Meld[];
  /** The tile appended after `+`, or `null`. */
  winningTile: TileId | null;
}

const MELD_TYPE_NAMES: Readonly<Record<string, MeldType>> = {
  chi: 'chi',
  pon: 'pon',
  kan: 'daiminkan',
  daiminkan: 'daiminkan',
  minkan: 'daiminkan',
  shouminkan: 'shouminkan',
  ankan: 'ankan',
};

/** Hands out distinct physical copies so a fixture never accidentally reuses one tile twice. */
class CopyAllocator {
  private readonly taken = new Set<TileId>();

  take(str: TileStr): TileId {
    const kind = tileStrToKind(str);
    const red = redCopyOf(kind);
    const wantRed = str.charCodeAt(0) === 48; /* '0' */

    if (wantRed) {
      if (red === null) throw new SyntaxError(`No red copy exists for ${str}`);
      if (this.taken.has(red)) throw new SyntaxError(`Red ${str} used twice`);
      this.taken.add(red);
      return red;
    }

    const base = kind * COPIES_PER_KIND;
    for (let copy = 0; copy < COPIES_PER_KIND; copy++) {
      const id = base + copy;
      if (id === red) continue;
      if (this.taken.has(id)) continue;
      this.taken.add(id);
      return id;
    }
    // Only reachable for a five: three ordinary copies gone, so the fourth must be the red one.
    if (red !== null && !this.taken.has(red)) {
      this.taken.add(red);
      return red;
    }
    throw new SyntaxError(`More than ${String(COPIES_PER_KIND)} copies of ${str}`);
  }
}

interface RawTile {
  str: TileStr;
  called: boolean;
}

/**
 * Read one `123m`-style run.
 *
 * Ranks accumulate until a suit letter closes them, so `123m` and `1m2m3m` are the same thing and
 * `12` with no suit is an error rather than a silent drop.
 */
function readTileRun(source: string, start: number, out: RawTile[]): number {
  let i = start;
  const pending: { rank: string; called: boolean }[] = [];
  while (i < source.length) {
    const ch = source[i]!;
    if (ch >= '0' && ch <= '9') {
      pending.push({ rank: ch, called: false });
      i++;
      continue;
    }
    if (ch === '*') {
      const last = pending[pending.length - 1];
      if (last === undefined) throw new SyntaxError(`'*' must follow a tile: ${source}`);
      last.called = true;
      i++;
      continue;
    }
    if (ch === 'm' || ch === 'p' || ch === 's' || ch === 'z') {
      if (pending.length === 0) throw new SyntaxError(`Suit '${ch}' with no ranks: ${source}`);
      for (const { rank, called } of pending) {
        const str = `${rank}${ch}`;
        if (!isTileStr(str)) throw new SyntaxError(`Not a tile: ${str}`);
        out.push({ str, called });
      }
      return i + 1;
    }
    break;
  }
  if (pending.length > 0) throw new SyntaxError(`Ranks with no suit: ${source.slice(start)}`);
  return i;
}

/** Read every tile run until `stop` (or end of input). */
function readTiles(source: string, start: number, stop: string | null): [RawTile[], number] {
  const tiles: RawTile[] = [];
  let i = start;
  while (i < source.length) {
    const ch = source[i]!;
    if (stop !== null && ch === stop) break;
    if (ch === ' ') {
      i++;
      continue;
    }
    const next = readTileRun(source, i, tiles);
    if (next === i) throw new SyntaxError(`Unexpected '${ch}' in: ${source}`);
    i = next;
  }
  return [tiles, i];
}

function inferMeldType(kinds: number[], bracket: '[' | '<'): MeldType {
  if (bracket === '<') return 'ankan';
  if (kinds.length === 4) return 'daiminkan';
  if (kinds.length !== 3)
    throw new SyntaxError(`A meld is 3 or 4 tiles, got ${String(kinds.length)}`);
  const [a, b, c] = kinds as [number, number, number];
  if (a === b && b === c) return 'pon';
  return 'chi';
}

const DEFAULT_FROM: Readonly<Record<MeldType, Seat>> = {
  // Chi is only ever from the player to your left; the others can come from anywhere, so the
  // default is arbitrary and any test that cares writes `@n`.
  chi: 3,
  pon: 1,
  daiminkan: 1,
  shouminkan: 1,
  ankan: 0,
};

function buildMeld(
  raw: RawTile[],
  bracket: '[' | '<',
  explicitType: MeldType | null,
  from: Seat | null,
  alloc: CopyAllocator,
): Meld {
  const kinds = raw.map((t) => tileStrToKind(t.str));
  const type = explicitType ?? inferMeldType(kinds, bracket);

  if (type === 'chi') {
    if (kinds.length !== 3) throw new SyntaxError('A chi is 3 tiles');
    const sorted = [...kinds].sort((x, y) => x - y);
    const [a, b, c] = sorted as [number, number, number];
    if (isHonorKind(a) || b !== a + 1 || c !== a + 2 || a % 9 > 6) {
      throw new SyntaxError('A chi must be three consecutive tiles of one suit');
    }
  } else if (kinds.some((k) => k !== kinds[0])) {
    throw new SyntaxError(`A ${type} must be identical tiles`);
  }

  const expected = type === 'chi' || type === 'pon' ? 3 : 4;
  if (kinds.length !== expected) {
    throw new SyntaxError(`A ${type} is ${String(expected)} tiles, got ${String(kinds.length)}`);
  }

  const tiles = raw.map((t) => alloc.take(t.str));
  const markedIndex = raw.findIndex((t) => t.called);

  if (type === 'ankan') {
    return { type, tiles, calledTile: null, from: null, calledIndex: null };
  }
  const calledIndex = markedIndex >= 0 ? markedIndex : 0;
  return {
    type,
    tiles,
    calledTile: tiles[calledIndex]!,
    from: from ?? DEFAULT_FROM[type],
    calledIndex,
  };
}

function parseMeld(source: string, start: number, alloc: CopyAllocator): [Meld, number] {
  const bracket = source[start] as '[' | '<';
  const close = bracket === '[' ? ']' : '>';
  const end = source.indexOf(close, start + 1);
  if (end < 0) throw new SyntaxError(`Unclosed '${bracket}' in: ${source}`);

  let body = source.slice(start + 1, end).trim();

  let explicitType: MeldType | null = null;
  const colon = body.indexOf(':');
  if (colon >= 0) {
    const name = body.slice(0, colon).trim().toLowerCase();
    const resolved = MELD_TYPE_NAMES[name];
    if (resolved === undefined) throw new SyntaxError(`Unknown meld type '${name}'`);
    explicitType = resolved;
    body = body.slice(colon + 1).trim();
  }

  let from: Seat | null = null;
  const at = body.indexOf('@');
  if (at >= 0) {
    const seat = Number(body.slice(at + 1).trim());
    if (seat !== 0 && seat !== 1 && seat !== 2 && seat !== 3) {
      throw new SyntaxError(`Not a seat: @${body.slice(at + 1)}`);
    }
    from = seat;
    body = body.slice(0, at).trim();
  }

  const [raw] = readTiles(body, 0, null);
  return [buildMeld(raw, bracket, explicitType, from, alloc), end + 1];
}

/**
 * Parse fixture notation into physical tiles and melds.
 *
 * Deliberately strict: an unparsable fixture is a broken test, and a silently-dropped tile in a fu
 * fixture would be indistinguishable from a scoring bug.
 */
export function parseHand(source: string): ParsedHand {
  return parseWith(new CopyAllocator(), source);
}

/**
 * Parse several hands that must not share a physical tile.
 *
 * Four starting hands drawn from one wall cannot both hold "the" 5p, so they are allocated from a
 * single pool and the fifth copy of anything throws rather than silently aliasing.
 */
export function parseHands(sources: readonly string[]): ParsedHand[] {
  const alloc = new CopyAllocator();
  return sources.map((source) => parseWith(alloc, source));
}

function parseWith(alloc: CopyAllocator, source: string): ParsedHand {
  const concealed: TileId[] = [];
  const melds: Meld[] = [];
  let winningTile: TileId | null = null;

  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '[' || ch === '<') {
      const [meld, next] = parseMeld(source, i, alloc);
      melds.push(meld);
      i = next;
      continue;
    }
    if (ch === '+') {
      if (winningTile !== null) throw new SyntaxError(`More than one winning tile: ${source}`);
      const [raw, next] = readTiles(source, i + 1, null);
      if (raw.length !== 1) throw new SyntaxError(`'+' takes exactly one tile: ${source}`);
      winningTile = alloc.take(raw[0]!.str);
      i = next;
      continue;
    }
    const raw: RawTile[] = [];
    const next = readTileRun(source, i, raw);
    if (next === i) throw new SyntaxError(`Unexpected '${ch}' in: ${source}`);
    for (const tile of raw) concealed.push(alloc.take(tile.str));
    i = next;
  }

  return { concealed: sortTiles(concealed), sequence: concealed, melds, winningTile };
}

/**
 * Tiles in the order they were written.
 *
 * Written order, not sorted order: a draw sequence or a stacked wall is a sequence, and silently
 * sorting `"9s 6m"` into `"6m 9s"` would deal the wrong tile on the wrong turn.
 */
function flatten(parsed: ParsedHand): TileId[] {
  if (parsed.melds.length > 0) throw new SyntaxError('parseTiles does not accept melds');
  return parsed.winningTile === null ? parsed.sequence : [...parsed.sequence, parsed.winningTile];
}

/** Just the tiles — for wall fixtures and probe helpers. */
export function parseTiles(source: string): TileId[] {
  return flatten(parseHand(source));
}

/** {@link parseTiles} for several groups that must not overlap. */
export function parseTileGroups(sources: readonly string[]): TileId[][] {
  return parseHands(sources).map(flatten);
}
