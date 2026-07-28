/**
 * Tile encoding — the canonical representation used by every layer.
 *
 * Spec: `docs/03-domain-model.md` §1.
 *
 * Three representations, deliberately distinct:
 *
 * - `TileKind` (0…33)  — the 34 distinct faces. Analysis form.
 * - `TileId`   (0…135) — a physical copy: `kind * 4 + copy`. Storage/engine form; knows red fives.
 * - `TileStr`  ("5m")  — wire/log/fixture form. The protocol only ever carries this.
 *
 * The engine works in `TileId`, the wire carries `TileStr`. Never mix them in one variable.
 *
 * This module has ZERO dependencies (not even zod) — see `docs/06-backend.md` §1.
 */
/** One of the 34 distinct tile faces, `0…33`. */
export type TileKind = number;
/** One of the 136 physical tiles, `0…135`. `kind = id >> 2`. */
export type TileId = number;
/** Numbered suits. */
export type Suit = 'm' | 'p' | 's';
/** Suit of a kind, where `z` covers winds + dragons. */
export type TileSuit = Suit | 'z';
type Rank1To9 = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';
type Rank1To7 = '1' | '2' | '3' | '4' | '5' | '6' | '7';
/** `1m`…`9m`, `1p`…`9p`, `1s`…`9s` */
export type SuitedTileStr = `${Rank1To9}${Suit}`;
/** `0m` / `0p` / `0s` — the red five of that suit. */
export type RedTileStr = `0${Suit}`;
/** `1z`…`7z` = E, S, W, N, Haku, Hatsu, Chun. */
export type HonorTileStr = `${Rank1To7}z`;
/** Wire notation for a single tile. 37 possible values. */
export type TileStr = SuitedTileStr | RedTileStr | HonorTileStr;
/** Number of distinct faces. */
export declare const TILE_KIND_COUNT = 34;
/** Number of physical tiles in a set. */
export declare const TILE_COUNT = 136;
/** Copies of each kind. */
export declare const COPIES_PER_KIND = 4;
/** Tiles set aside as the dead wall. */
export declare const DEAD_WALL_SIZE = 14;
/** Live-wall draws available in a hand: 136 − 14 dead − 13×4 dealt. */
export declare const LIVE_WALL_DRAWS = 70;
/** Maximum dora indicators (1 initial + 4 kan dora). */
export declare const MAX_DORA_INDICATORS = 5;
/** First kind of each group. */
export declare const KIND_MAN_1 = 0;
export declare const KIND_PIN_1 = 9;
export declare const KIND_SOU_1 = 18;
export declare const KIND_EAST = 27;
export declare const KIND_SOUTH = 28;
export declare const KIND_WEST = 29;
export declare const KIND_NORTH = 30;
export declare const KIND_HAKU = 31;
export declare const KIND_HATSU = 32;
export declare const KIND_CHUN = 33;
/** Kinds that have a red copy: 5m, 5p, 5s. */
export declare const RED_FIVE_KINDS: readonly TileKind[];
/**
 * The three red fives are fixed physical instances (Tenhou convention):
 * `5m → 16`, `5p → 52`, `5s → 88` — i.e. copy 0 of each five.
 */
export declare const RED_TILE_IDS: readonly TileId[];
/** Every legal `TileStr`, in canonical order (red five last within its suit). */
export declare const ALL_TILE_STRS: readonly ["1m", "2m", "3m", "4m", "5m", "6m", "7m", "8m", "9m", "0m", "1p", "2p", "3p", "4p", "5p", "6p", "7p", "8p", "9p", "0p", "1s", "2s", "3s", "4s", "5s", "6s", "7s", "8s", "9s", "0s", "1z", "2z", "3z", "4z", "5z", "6z", "7z"];
export declare function isTileKind(value: unknown): value is TileKind;
export declare function isTileId(value: unknown): value is TileId;
export declare function isTileStr(value: unknown): value is TileStr;
/** The face of a physical tile. */
export declare function kindOf(id: TileId): TileKind;
/** Which of the 4 copies (`0…3`) a physical tile is. */
export declare function copyOf(id: TileId): number;
/** The physical tile for `kind`'s `copy`-th instance. */
export declare function tileIdOf(kind: TileKind, copy: number): TileId;
export declare function isRedTileId(id: TileId): boolean;
export declare function isRedTileStr(value: TileStr): boolean;
export declare function isHonorKind(kind: TileKind): boolean;
export declare function isTerminalKind(kind: TileKind): boolean;
/** Terminal **or** honor — the 13 kinds used by kokushi / chanta / junchan / honroutou. */
export declare function isYaochuuKind(kind: TileKind): boolean;
export declare function isSimpleKind(kind: TileKind): boolean;
export declare function isWindKind(kind: TileKind): boolean;
export declare function isDragonKind(kind: TileKind): boolean;
/** `m` | `p` | `s` | `z`. */
export declare function suitOfKind(kind: TileKind): TileSuit;
/** `1…9` for numbered suits, `1…7` for honors (E S W N Haku Hatsu Chun). */
export declare function rankOfKind(kind: TileKind): number;
/** Inverse of {@link suitOfKind} + {@link rankOfKind}. */
export declare function kindOfSuitRank(suit: TileSuit, rank: number): TileKind;
/** The 13 terminal/honor kinds, in kind order. */
export declare const YAOCHUU_KINDS: readonly TileKind[];
/** The canonical (non-red) wire string for a face. */
export declare function kindToStr(kind: TileKind): TileStr;
/** Exact wire form of a physical tile — red fives render as `0m` / `0p` / `0s`. */
export declare function tileIdToStr(id: TileId): TileStr;
/** The face a wire string denotes. `0m` → kind 4 (5m). */
export declare function tileStrToKind(value: TileStr): TileKind;
/**
 * A *canonical* physical tile for a wire string.
 *
 * `TileStr → TileId` is lossy in general (three ordinary 5m exist), so this returns a stable
 * representative: the red instance for `0m`/`0p`/`0s`, and the first non-red copy otherwise.
 * The server resolves a client's `TileStr` against that player's actual hand — it never uses
 * this function to decide *which* copy a player meant.
 */
export declare function tileStrToCanonicalId(value: TileStr): TileId;
/**
 * Sort order for wire tiles: by kind, red five first within its kind.
 * Matches ascending `TileId` order, which is how hands are stored.
 */
export declare function compareTileStr(a: TileStr, b: TileStr): number;
/**
 * Indicator → dora, cyclic within its group.
 *
 * `1m…8m → 2m…9m`, `9m → 1m` (same for p/s); `E→S→W→N→E`; `Haku→Hatsu→Chun→Haku`.
 * Red fives are counted separately and are never derived from an indicator.
 */
export declare function doraFromIndicatorKind(indicator: TileKind): TileKind;
/** {@link doraFromIndicatorKind} for a physical indicator tile. */
export declare function doraFromIndicator(indicator: TileId): TileKind;
export {};
