/**
 * Every valid reading of a winning hand.
 *
 * Spec: `docs/04-game-engine.md` §1.3.
 *
 * `decompose()` returns **all** partitions, not the first one found, because which reading you take
 * changes the score: `111222333m` is three triplets *or* three identical sequences, and
 * `11122333m` splits several ways. The scorer evaluates every one and picks by payout.
 */

import { TILE_KIND_COUNT, YAOCHUU_KINDS, isHonorKind } from '@contracts/tiles.js';
import type { TileKind } from '@contracts/tiles.js';

import { isKanMeld, isOpenMeld, meldKind } from '../meld.js';
import type { Meld } from '../meld.js';
import { countsTotal } from './counts.js';
import type { TileCounts } from './counts.js';

export type BlockType = 'shuntsu' | 'koutsu' | 'kantsu' | 'pair';

export interface Block {
  type: BlockType;
  /** Lowest kind for a shuntsu; the repeated kind otherwise. */
  kind: TileKind;
  /** Came from a declared meld rather than concealed tiles. */
  fromMeld: boolean;
  /**
   * Publicly open — any meld except ankan. Concealed blocks are `false` here even when the winning
   * tile completed them by ron; that adjustment belongs to the fu/yaku pass, which is the only
   * place that knows the winning tile.
   */
  open: boolean;
}

export type HandForm = 'standard' | 'chiitoi' | 'kokushi';

export interface Decomposition {
  form: HandForm;
  /** Standard: 4 sets + 1 pair. Chiitoi: 7 pairs. Kokushi: empty — the shape is fixed. */
  blocks: Block[];
  /** The pair's kind; for kokushi, the duplicated yaochuu kind. */
  pairKind: TileKind;
}

function block(type: BlockType, kind: TileKind, fromMeld = false, open = false): Block {
  return { type, kind, fromMeld, open };
}

function meldToBlock(meld: Meld): Block {
  const type: BlockType = isKanMeld(meld) ? 'kantsu' : meld.type === 'chi' ? 'shuntsu' : 'koutsu';
  return block(type, meldKind(meld), true, isOpenMeld(meld));
}

/** Stable ordering so that two readings of the same hand compare equal. */
function blockKey(b: Block): string {
  return `${b.type}:${String(b.kind)}:${b.fromMeld ? 'm' : 'h'}:${b.open ? 'o' : 'c'}`;
}

function decompositionKey(blocks: readonly Block[], pairKind: TileKind): string {
  return `${String(pairKind)}|${blocks.map(blockKey).sort().join(',')}`;
}

/**
 * Partition `work` into exactly `need` sets, using every tile.
 *
 * Always resolves the lowest remaining kind first: any set containing it must start at it, so the
 * branching is over "which set type covers the lowest tile" and the recursion stays shallow.
 */
function partitionSets(work: Uint8Array, need: number, acc: Block[], out: Block[][]): void {
  let i = 0;
  while (i < TILE_KIND_COUNT && work[i] === 0) i++;
  if (i >= TILE_KIND_COUNT) {
    if (need === 0) out.push(acc.slice());
    return;
  }
  if (need === 0) return;

  if (work[i]! >= 3) {
    work[i]! -= 3;
    acc.push(block('koutsu', i));
    partitionSets(work, need - 1, acc, out);
    acc.pop();
    work[i]! += 3;
  }

  if (!isHonorKind(i) && i % 9 <= 6 && work[i + 1]! > 0 && work[i + 2]! > 0) {
    work[i]!--;
    work[i + 1]!--;
    work[i + 2]!--;
    acc.push(block('shuntsu', i));
    partitionSets(work, need - 1, acc, out);
    acc.pop();
    work[i]!++;
    work[i + 1]!++;
    work[i + 2]!++;
  }
}

/**
 * All standard (4 sets + pair) readings.
 *
 * The pair is chosen up front rather than discovered mid-search — it makes the remaining problem
 * "partition everything into sets", which has no partial states to reason about.
 */
export function decomposeStandard(
  counts: TileCounts,
  melds: readonly Meld[] = [],
): Decomposition[] {
  const meldBlocks = melds.map(meldToBlock);
  const need = 4 - melds.length;
  if (need < 0) return [];
  if (countsTotal(counts) !== need * 3 + 2) return [];

  const work = Uint8Array.from(counts);
  const seen = new Set<string>();
  const results: Decomposition[] = [];

  for (let pairKind = 0; pairKind < TILE_KIND_COUNT; pairKind++) {
    if (work[pairKind]! < 2) continue;
    work[pairKind]! -= 2;

    const partitions: Block[][] = [];
    partitionSets(work, need, [], partitions);
    for (const sets of partitions) {
      const blocks = [...meldBlocks, ...sets, block('pair', pairKind)];
      const key = decompositionKey(blocks, pairKind);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ form: 'standard', blocks, pairKind });
    }

    work[pairKind]! += 2;
  }

  return results;
}

/** The chiitoitsu reading, if the hand is seven distinct pairs. Closed hands only. */
export function decomposeChiitoi(counts: TileCounts, melds: readonly Meld[] = []): Decomposition[] {
  if (melds.length > 0) return [];
  if (countsTotal(counts) !== 14) return [];
  const blocks: Block[] = [];
  for (let k = 0; k < TILE_KIND_COUNT; k++) {
    const n = counts[k]!;
    if (n === 0) continue;
    // Four of a kind is one pair, not two — `1111m` cannot stand in for two of the seven.
    if (n !== 2) return [];
    blocks.push(block('pair', k));
  }
  if (blocks.length !== 7) return [];
  return [{ form: 'chiitoi', blocks, pairKind: blocks[0]!.kind }];
}

/** The kokushi musou reading: all 13 yaochuu kinds plus one duplicate. Closed hands only. */
export function decomposeKokushi(counts: TileCounts, melds: readonly Meld[] = []): Decomposition[] {
  if (melds.length > 0) return [];
  if (countsTotal(counts) !== 14) return [];
  let pairKind = -1;
  for (const kind of YAOCHUU_KINDS) {
    const n = counts[kind]!;
    if (n === 0) return [];
    if (n === 2) {
      if (pairKind >= 0) return [];
      pairKind = kind;
    } else if (n !== 1) {
      return [];
    }
  }
  if (pairKind < 0) return [];
  return [{ form: 'kokushi', blocks: [], pairKind }];
}

/**
 * Every reading of the hand, standard and special.
 *
 * `counts` is the concealed tiles **including** the winning tile; `melds` are the declared sets.
 * An empty result means the shape is not a winning hand.
 */
export function decompose(counts: TileCounts, melds: readonly Meld[] = []): Decomposition[] {
  return [
    ...decomposeStandard(counts, melds),
    ...decomposeChiitoi(counts, melds),
    ...decomposeKokushi(counts, melds),
  ];
}
