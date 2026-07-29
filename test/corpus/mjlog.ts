/**
 * Tenhou `.mjlog` parser. Dev-only — nothing in `src/` imports this and it never ships.
 *
 * Spec: `docs/04-game-engine.md` §5 ("Conformance").
 *
 * A `.mjlog` is gzipped XML with one self-closing element per game event, in order:
 *
 * ```xml
 * <GO type="169" .../>                     lobby + ruleset bits
 * <INIT seed="0,0,0,0,1,97" ten="..." oya="0" hai0="73,107,..." hai1="..."/>
 * <T6/> <D114/>                            player 0 draws tile 6, discards tile 114
 * <U31/> <E133/>                           player 1 draws, discards
 * <N who="2" m="22122"/>                   a call, packed into one 16-bit field
 * <REACH who="1" step="1"/>                riichi declared; step 2 follows the discard
 * <DORA hai="97"/>                         kan dora flipped
 * <AGARI ba="0,1" hai="..." ten="40,5200,0" yaku="1,1,2,1,..." who="1" fromWho="3" sc="..."/>
 * <RYUUKYOKU type="yao9" sc="..." hai0="..."/>
 * ```
 *
 * Tile numbers are `0…135` with `kind = id >> 2` in the order 1m…9m, 1p…9p, 1s…9s, ESWN, haku,
 * hatsu, chun, and the red fives at 16 / 52 / 88. That is *exactly* the engine's `TileId`, so this
 * parser does no tile conversion at all — see `contracts/tiles.ts`, which adopted the convention
 * deliberately.
 *
 * The parser is total over what it accepts: anything it does not recognise raises rather than being
 * skipped, because a silently-dropped call would turn into a phantom engine divergence later.
 */

import { gunzipSync } from 'node:zlib';

import type { Seat } from '../../src/contracts/actions.js';
import type { TileId, TileKind } from '../../src/contracts/tiles.js';

import { decodeGameType } from './source.js';
import type { GameRules } from './source.js';

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface MjlogDraw {
  t: 'draw';
  seat: Seat;
  tile: TileId;
}

export interface MjlogDiscard {
  t: 'discard';
  seat: Seat;
  tile: TileId;
}

/** A decoded `<N>` element. `from === seat` for an ankan or a shouminkan. */
export interface MjlogCall {
  t: 'call';
  seat: Seat;
  from: Seat;
  type: 'chi' | 'pon' | 'daiminkan' | 'shouminkan' | 'ankan';
  /** All tiles of the finished meld — 3 for chi/pon, 4 for any kan. */
  tiles: TileId[];
  /** The tile taken from a discard, or added to a pon; `null` for an ankan. */
  called: TileId | null;
}

/** `step: 1` precedes the declaring discard, `step: 2` confirms it and carries the new scores. */
export interface MjlogReach {
  t: 'reach';
  seat: Seat;
  step: 1 | 2;
  /** Scores after the deposit, in hundreds. Present on step 2 only. */
  scores: number[] | null;
}

export interface MjlogDora {
  t: 'dora';
  indicator: TileId;
}

/** A player dropped out. Tenhou keeps playing them as a bot; the log is otherwise unaffected. */
export interface MjlogBye {
  t: 'bye';
  seat: Seat;
}

export interface MjlogAgari {
  t: 'agari';
  seat: Seat;
  /** The discarder; `=== seat` for a tsumo. */
  from: Seat;
  /** The concealed part of the winning hand, winning tile included. */
  hand: TileId[];
  winningTile: TileId;
  melds: MjlogCall[];
  fu: number;
  /** Points gained from the other seats. Excludes honba and riichi sticks. */
  points: number;
  /** 0 below mangan, then mangan, haneman, baiman, sanbaiman, yakuman. */
  limit: number;
  /** `(tenhouYakuId, han)` pairs. Empty for a true yakuman. */
  yaku: { id: number; han: number }[];
  /** Tenhou yakuman ids. Empty for an ordinary hand. */
  yakuman: number[];
  doraIndicators: TileId[];
  uraIndicators: TileId[];
  honba: number;
  riichiSticks: number;
  /** Per-seat score change, in points. */
  scoreDeltas: number[];
  /** Sekinin barai: the seat Tenhou made liable, if any. */
  paoSeat: Seat | null;
  /** Final placements, present on the last hand of the game. */
  owari: number[] | null;
}

export type MjlogRyuukyokuReason =
  | 'exhaustive'
  | 'nagashi_mangan'
  | 'kyuushu_kyuuhai'
  | 'suufon_renda'
  | 'suucha_riichi'
  | 'suukaikan'
  | 'sanchahou';

export interface MjlogRyuukyoku {
  t: 'ryuukyoku';
  reason: MjlogRyuukyokuReason;
  /** Index === seat. Tenhou reveals exactly the tenpai hands, so presence *is* the tenpai flag. */
  revealed: (TileId[] | null)[];
  honba: number;
  riichiSticks: number;
  scoreDeltas: number[];
  owari: number[] | null;
}

export type MjlogEvent =
  | MjlogDraw
  | MjlogDiscard
  | MjlogCall
  | MjlogReach
  | MjlogDora
  | MjlogBye
  | MjlogAgari
  | MjlogRyuukyoku;

/** One hand: everything between an `<INIT>` and the `<AGARI>`/`<RYUUKYOKU>` that ends it. */
export interface MjlogHand {
  /** 0-based, counting every hand of the game including repeats. */
  index: number;
  /** East 1 = 0, East 2 = 1, … South 1 = 4. Tenhou's `seed[0]`. */
  kyoku: number;
  honba: number;
  riichiSticks: number;
  dealer: Seat;
  /** Points at the start of the hand. */
  scores: number[];
  firstDoraIndicator: TileId;
  /** Index === seat, 13 tiles each. */
  startingHands: TileId[][];
  events: MjlogEvent[];
  /** The last event, hoisted for convenience — every hand has exactly one. */
  result: MjlogAgari[] | MjlogRyuukyoku;
}

export interface MjlogGame {
  id: string;
  /** The raw `<GO type>` value. */
  gameType: number;
  rules: GameRules;
  hands: MjlogHand[];
}

export class MjlogParseError extends Error {}

// ---------------------------------------------------------------------------
// Meld bitfield
// ---------------------------------------------------------------------------

const CHI_FLAG = 0x04;
const PON_OR_KAKAN_FLAG = 0x18;
const PON_FLAG = 0x08;
const NUKI_FLAG = 0x20;

/**
 * Decode the `m` field of an `<N>` element.
 *
 * The layout is Tenhou's, and it is dense: the low bits pick the meld type and the relative seat
 * the tile came from, and the high bits pack the tile kind together with *which of the four copies*
 * took part. The copy indices are the whole reason this is worth decoding exactly rather than by
 * kind — they are what tells a red five from an ordinary one, which changes the hand's value.
 *
 * `who` is needed because the source seat is stored as an offset from the caller.
 */
export function decodeMeld(who: Seat, m: number): MjlogCall {
  const relative = m & 0x3;
  const from = ((who + relative) % 4) as Seat;

  if ((m & CHI_FLAG) !== 0) {
    let packed = (m & 0xfc00) >> 10;
    const calledIndex = packed % 3;
    packed = Math.floor(packed / 3);
    // The run's lowest tile, as a rank within its suit: 7 possible runs per suit, 3 suits.
    const base = (Math.floor(packed / 7) * 9 + (packed % 7)) * 4;
    const tiles = [
      base + 0 + ((m & 0x0018) >> 3),
      base + 4 + ((m & 0x0060) >> 5),
      base + 8 + ((m & 0x0180) >> 7),
    ];
    return { t: 'call', seat: who, from, type: 'chi', tiles, called: tiles[calledIndex]! };
  }

  if ((m & PON_OR_KAKAN_FLAG) !== 0) {
    let packed = (m & 0xfe00) >> 9;
    const calledIndex = packed % 3;
    packed = Math.floor(packed / 3);
    const odd = (m & 0x0060) >> 5;
    const rest = [0, 1, 2, 3].filter((copy) => copy !== odd).map((copy) => packed * 4 + copy);

    if ((m & PON_FLAG) !== 0) {
      // `odd` is the copy left in the wall or someone's hand.
      return { t: 'call', seat: who, from, type: 'pon', tiles: rest, called: rest[calledIndex]! };
    }
    // Shouminkan: `odd` is the copy being added, and the other three are the original pon. The
    // called tile stays the one the pon took — Tenhou keeps the original call, and so does the
    // engine's `Meld`, because sekinin barai and the rotated-tile rendering both need it.
    const added = packed * 4 + odd;
    return {
      t: 'call',
      seat: who,
      from,
      type: 'shouminkan',
      tiles: [...rest, added],
      called: rest[calledIndex]!,
    };
  }

  if ((m & NUKI_FLAG) !== 0) {
    // North-tile extraction. Three-player only, and those games are filtered out before here.
    throw new MjlogParseError('Nuki is a three-player call and is not replayable');
  }

  const tile = (m & 0xff00) >> 8;
  const kind = tile >> 2;
  const tiles = [0, 1, 2, 3].map((copy) => kind * 4 + copy);
  if (relative === 0) {
    return { t: 'call', seat: who, from: who, type: 'ankan', tiles, called: null };
  }
  return { t: 'call', seat: who, from, type: 'daiminkan', tiles, called: tile };
}

/** The kind an ankan is of — the only thing the engine's `ankan` action needs. */
export function ankanKind(call: MjlogCall): TileKind {
  return call.tiles[0]! >> 2;
}

// ---------------------------------------------------------------------------
// XML scanning
// ---------------------------------------------------------------------------

interface RawTag {
  name: string;
  attrs: Map<string, string>;
}

const TAG_RE = /<([A-Za-z0-9]+)((?:\s+[A-Za-z0-9]+="[^"]*")*)\s*\/?>/g;
const ATTR_RE = /([A-Za-z0-9]+)="([^"]*)"/g;

function* scanTags(xml: string): Generator<RawTag> {
  TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAG_RE.exec(xml)) !== null) {
    const attrs = new Map<string, string>();
    const attrText = match[2] ?? '';
    ATTR_RE.lastIndex = 0;
    let attr: RegExpExecArray | null;
    while ((attr = ATTR_RE.exec(attrText)) !== null) attrs.set(attr[1]!, attr[2]!);
    yield { name: match[1]!, attrs };
  }
}

function ints(value: string | undefined): number[] {
  if (value === undefined || value === '') return [];
  return value.split(',').map((part) => {
    const parsed = Number.parseInt(part, 10);
    if (!Number.isFinite(parsed)) throw new MjlogParseError(`Not a number list: ${value}`);
    return parsed;
  });
}

function required(tag: RawTag, name: string): string {
  const value = tag.attrs.get(name);
  if (value === undefined) {
    throw new MjlogParseError(`<${tag.name}> is missing @${name}`);
  }
  return value;
}

function seatOf(value: string): Seat {
  const seat = Number.parseInt(value, 10);
  if (seat !== 0 && seat !== 1 && seat !== 2 && seat !== 3) {
    throw new MjlogParseError(`Not a seat: ${value}`);
  }
  return seat;
}

/**
 * Draw and discard are encoded in the tag *name*: `T`…`W` draw for seats 0…3, `D`…`G` discard.
 * The tile number follows the letter, so `<T6/>` is "seat 0 drew tile 6".
 */
const DRAW_LETTERS = 'TUVW';
const DISCARD_LETTERS = 'DEFG';

function tileMove(name: string): { seat: Seat; tile: TileId; draw: boolean } | null {
  const letter = name[0]!;
  const drawSeat = DRAW_LETTERS.indexOf(letter);
  const discardSeat = DISCARD_LETTERS.indexOf(letter);
  if (drawSeat < 0 && discardSeat < 0) return null;
  const digits = name.slice(1);
  if (digits === '' || !/^\d+$/.test(digits)) return null;
  const tile = Number.parseInt(digits, 10);
  if (tile < 0 || tile > 135) throw new MjlogParseError(`Tile out of range: ${name}`);
  return { seat: (drawSeat < 0 ? discardSeat : drawSeat) as Seat, tile, draw: drawSeat >= 0 };
}

// ---------------------------------------------------------------------------
// Result elements
// ---------------------------------------------------------------------------

/** `sc="250,0,240,62,250,0,250,-52"` — alternating before/delta, both in hundreds. */
function scoreDeltas(value: string): number[] {
  const raw = ints(value);
  if (raw.length !== 8) throw new MjlogParseError(`@sc has ${String(raw.length)} entries, want 8`);
  return [0, 1, 2, 3].map((seat) => raw[seat * 2 + 1]! * 100);
}

/** `owari="92,-30.8,495,59.5,..."` — final points and net score per seat. */
function owariOf(tag: RawTag): number[] | null {
  const value = tag.attrs.get('owari');
  if (value === undefined) return null;
  return value.split(',').map((part) => Number.parseFloat(part));
}

function parseAgari(tag: RawTag, melds: MjlogCall[]): MjlogAgari {
  const [honba = 0, riichiSticks = 0] = ints(required(tag, 'ba'));
  const ten = ints(required(tag, 'ten'));
  if (ten.length !== 3) throw new MjlogParseError('@ten must be fu,points,limit');

  const flat = ints(tag.attrs.get('yaku'));
  const yaku: { id: number; han: number }[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) yaku.push({ id: flat[i]!, han: flat[i + 1]! });

  const paoRaw = tag.attrs.get('paoWho');

  return {
    t: 'agari',
    seat: seatOf(required(tag, 'who')),
    from: seatOf(required(tag, 'fromWho')),
    hand: ints(required(tag, 'hai')),
    winningTile: Number.parseInt(required(tag, 'machi'), 10),
    melds,
    fu: ten[0]!,
    points: ten[1]!,
    limit: ten[2]!,
    yaku,
    yakuman: ints(tag.attrs.get('yakuman')),
    doraIndicators: ints(tag.attrs.get('doraHai')),
    uraIndicators: ints(tag.attrs.get('doraHaiUra')),
    honba,
    riichiSticks,
    scoreDeltas: scoreDeltas(required(tag, 'sc')),
    paoSeat: paoRaw === undefined ? null : seatOf(paoRaw),
    owari: owariOf(tag),
  };
}

const RYUUKYOKU_REASONS: Readonly<Record<string, MjlogRyuukyokuReason>> = {
  nm: 'nagashi_mangan',
  yao9: 'kyuushu_kyuuhai',
  kaze4: 'suufon_renda',
  reach4: 'suucha_riichi',
  kan4: 'suukaikan',
  ron3: 'sanchahou',
};

function parseRyuukyoku(tag: RawTag): MjlogRyuukyoku {
  const type = tag.attrs.get('type');
  const reason = type === undefined ? 'exhaustive' : RYUUKYOKU_REASONS[type];
  if (reason === undefined) throw new MjlogParseError(`Unknown ryuukyoku type: ${type ?? ''}`);
  const [honba = 0, riichiSticks = 0] = ints(required(tag, 'ba'));

  return {
    t: 'ryuukyoku',
    reason,
    revealed: [0, 1, 2, 3].map((seat) => {
      const hand = tag.attrs.get(`hai${String(seat)}`);
      return hand === undefined ? null : ints(hand);
    }),
    honba,
    riichiSticks,
    scoreDeltas: scoreDeltas(required(tag, 'sc')),
    owari: owariOf(tag),
  };
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

/** Gunzip when the bytes are gzipped, otherwise decode as UTF-8. */
export function mjlogToXml(bytes: Buffer): string {
  const unpacked =
    bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
  return unpacked.toString('utf8');
}

/**
 * Parse one game.
 *
 * Consecutive `<AGARI>` elements are one result: that is how Tenhou writes a double ron, and the
 * two payments have to be settled together for the honba bonus and the riichi sticks to land on
 * the right seat.
 */
export function parseMjlog(xml: string, id: string): MjlogGame {
  let gameType: number | null = null;
  const hands: MjlogHand[] = [];

  let events: MjlogEvent[] = [];
  let pending: Omit<MjlogHand, 'events' | 'result'> | null = null;
  let agari: MjlogAgari[] = [];
  /** Melds per seat, so an `<AGARI>` can report the winner's finished melds. */
  let melds: MjlogCall[][] = [[], [], [], []];

  const closeHand = (result: MjlogAgari[] | MjlogRyuukyoku): void => {
    if (pending === null) throw new MjlogParseError('A result arrived before any <INIT>');
    hands.push({
      ...pending,
      events: [...events, ...(Array.isArray(result) ? result : [result])],
      result,
    });
    pending = null;
    events = [];
    agari = [];
    melds = [[], [], [], []];
  };

  const flushAgari = (): void => {
    if (agari.length > 0) closeHand(agari);
  };

  for (const tag of scanTags(xml)) {
    // A run of <AGARI> ends at the first element that is not one.
    if (tag.name !== 'AGARI' && agari.length > 0) flushAgari();

    const move = tileMove(tag.name);
    if (move !== null) {
      events.push(
        move.draw
          ? { t: 'draw', seat: move.seat, tile: move.tile }
          : { t: 'discard', seat: move.seat, tile: move.tile },
      );
      continue;
    }

    switch (tag.name) {
      case 'GO':
        gameType = Number.parseInt(required(tag, 'type'), 10);
        break;

      case 'INIT': {
        const seed = ints(required(tag, 'seed'));
        if (seed.length !== 6) throw new MjlogParseError('@seed must have 6 fields');
        pending = {
          index: hands.length,
          kyoku: seed[0]!,
          honba: seed[1]!,
          riichiSticks: seed[2]!,
          dealer: seatOf(required(tag, 'oya')),
          scores: ints(required(tag, 'ten')).map((hundreds) => hundreds * 100),
          firstDoraIndicator: seed[5]!,
          startingHands: [0, 1, 2, 3].map((seat) => ints(required(tag, `hai${String(seat)}`))),
        };
        break;
      }

      case 'N': {
        const call = decodeMeld(
          seatOf(required(tag, 'who')),
          Number.parseInt(required(tag, 'm'), 10),
        );
        events.push(call);
        if (call.type === 'shouminkan') {
          const index = melds[call.seat]!.findIndex(
            (meld) => meld.type === 'pon' && meld.tiles[0]! >> 2 === call.tiles[0]! >> 2,
          );
          if (index < 0) throw new MjlogParseError('A shouminkan with no pon to add to');
          melds[call.seat]![index] = call;
        } else {
          melds[call.seat]!.push(call);
        }
        break;
      }

      case 'REACH': {
        const step = Number.parseInt(required(tag, 'step'), 10);
        if (step !== 1 && step !== 2) throw new MjlogParseError(`Bad reach step: ${String(step)}`);
        const scores = tag.attrs.get('ten');
        events.push({
          t: 'reach',
          seat: seatOf(required(tag, 'who')),
          step,
          scores: scores === undefined ? null : ints(scores).map((hundreds) => hundreds * 100),
        });
        break;
      }

      case 'DORA':
        events.push({ t: 'dora', indicator: Number.parseInt(required(tag, 'hai'), 10) });
        break;

      case 'BYE':
        events.push({ t: 'bye', seat: seatOf(required(tag, 'who')) });
        break;

      case 'AGARI':
        agari.push(parseAgari(tag, [...melds[seatOf(required(tag, 'who'))]!]));
        break;

      case 'RYUUKYOKU':
        closeHand(parseRyuukyoku(tag));
        break;

      // Metadata that carries no game state: the shuffle seed (Tenhou's own PRNG, not ours),
      // player names and dan, the "game begins" marker, and mid-game reconnect notices.
      case 'SHUFFLE':
      case 'UN':
      case 'TAIKYOKU':
      case 'mjloggm':
        break;

      default:
        throw new MjlogParseError(`Unknown element <${tag.name}> in ${id}`);
    }
  }
  flushAgari();

  if (gameType === null) throw new MjlogParseError(`${id} has no <GO> element`);
  // `pending !== null` here means the log ends mid-hand, which Tenhou writes when a game is
  // abandoned. That hand was never pushed, and the completed hands before it are still sound.

  return { id, gameType, rules: decodeGameType(gameType), hands };
}

/** Parse straight from `.mjlog` bytes. */
export function parseMjlogBytes(bytes: Buffer, id: string): MjlogGame {
  return parseMjlog(mjlogToXml(bytes), id);
}
