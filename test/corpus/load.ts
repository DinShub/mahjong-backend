/**
 * Finding corpus logs on disk. Dev-only.
 *
 * Two corpora, chosen by the `CORPUS` environment variable:
 *
 * - **sample** (default) — `test/corpus/sample/*.xml`, a dozen games committed to the repo. Runs on
 *   every PR, needs no network, and is enough to catch a change that breaks the replay outright.
 * - **full** — `test/corpus/cache/*.mjlog`, whatever `npm run corpus:fetch` has downloaded. This is
 *   the one the M1 gate counts, and it is not committed.
 *
 * The sample is plain XML and the cache is gzipped, so both decode paths stay exercised.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseMjlogBytes } from './mjlog.js';
import type { MjlogGame } from './mjlog.js';
import { isReplayable } from './source.js';

const here = fileURLToPath(new URL('.', import.meta.url));

export const SAMPLE_DIR = path.join(here, 'sample');
export const CACHE_DIR = path.join(here, 'cache');

export type CorpusName = 'sample' | 'full';

export function selectedCorpus(): CorpusName {
  return process.env.CORPUS === 'full' ? 'full' : 'sample';
}

export function corpusDir(name: CorpusName): string {
  return name === 'full' ? CACHE_DIR : SAMPLE_DIR;
}

/** Log files in a corpus directory, sorted so a run is reproducible. Empty when there is none. */
export function corpusFiles(name: CorpusName): string[] {
  const dir = corpusDir(name);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((file) => file.endsWith('.mjlog') || file.endsWith('.xml'))
    .filter((file) => isReplayable(file))
    .sort()
    .map((file) => path.join(dir, file));
}

/** Parse one log file. The id is the filename, which is the Tenhou game id. */
export function loadGame(file: string): MjlogGame {
  const id = path.basename(file).replace(/\.(mjlog|xml)$/, '');
  return parseMjlogBytes(readFileSync(file), id);
}
