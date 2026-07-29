/**
 * Fetch and cache a corpus of public Tenhou logs for the conformance replay.
 *
 * Spec: `docs/04-game-engine.md` §5; `tasks/backlog.md` M1 → conformance.
 *
 *   npm run corpus:fetch                    top up the cache to 10 000 replayable hands
 *   npm run corpus:fetch -- --hands 500     stop at 500
 *   npm run corpus:fetch -- --sample 12     refresh the committed PR sample instead
 *   npm run corpus:fetch -- --stats         report what is already cached and exit
 *
 * The cache lives in `test/corpus/cache/` and is **not** committed: it is ~7 KB per game and
 * reproducible from this script. `test/corpus/sample/` holds a dozen games that *are* committed,
 * so a PR run has something to replay without touching the network. Only the nightly job needs
 * the full corpus.
 *
 * Two things this script owes tenhou.net, which serves these logs for free:
 *
 * - It is polite. Two requests in flight, a delay between them, and it stops the moment it has
 *   enough hands. A full cold fetch is a few thousand requests spread over ~20 minutes.
 * - It is resumable and idempotent. Re-running skips everything already on disk, so an interrupted
 *   fetch costs nothing to finish and nobody is tempted to re-download the corpus repeatedly.
 *
 * Logs are cached exactly as served (gzipped XML — that *is* the `.mjlog` format), so the bytes in
 * the cache are the bytes tenhou sent and no re-encoding step can corrupt the corpus.
 */

import { gunzipSync } from 'node:zlib';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isReplayable } from '../test/corpus/source.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cacheDir = path.join(repoRoot, 'test', 'corpus', 'cache');
const sampleDir = path.join(repoRoot, 'test', 'corpus', 'sample');

const ARCHIVE_LIST = 'https://tenhou.net/sc/raw/list.cgi';
const ARCHIVE_BASE = 'https://tenhou.net/sc/raw/dat/';
const LOG_BASE = 'https://tenhou.net/0/log/find.cgi?log=';

/** Requests in flight. Two is enough to keep the pipe busy without being rude. */
const CONCURRENCY = 2;
/** Pause between requests within a worker, in ms. */
const DELAY_MS = 120;
const MAX_RETRIES = 3;
/** Default target for the M1 gate. */
const DEFAULT_HANDS = 10_000;

const USER_AGENT =
  'mahjong-app conformance corpus fetcher (dev-only; contact via repository issues)';

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getBuffer(url: string, referer?: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(500 * 2 ** attempt);
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          ...(referer === undefined ? {} : { Referer: referer }),
        },
      });
      if (!response.ok) throw new Error(`HTTP ${String(response.status)} for ${url}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Failed after ${String(MAX_RETRIES)} attempts: ${url}`, { cause: lastError });
}

/**
 * The archives and the logs are both served as gzip *without* `Content-Encoding`, so `fetch` hands
 * back the compressed bytes. Sniff the magic number rather than trusting either.
 */
function maybeGunzip(buffer: Buffer): Buffer {
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return gunzipSync(buffer);
  return buffer;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * Hourly houou (`scc`) and tokujou (`scb`) archives, newest first.
 *
 * Both lobbies run the ruleset the engine implements; the difference is who is sitting at the
 * table, which conformance does not care about. Houou is listed first because its games are
 * longer on average, so it reaches the hand target in fewer requests.
 */
async function listArchives(): Promise<string[]> {
  const body = maybeGunzip(await getBuffer(ARCHIVE_LIST)).toString('utf8');
  const files = [...body.matchAll(/file:'([^']+)'/g)].map((match) => match[1]!);
  const houou = files
    .filter((file) => file.startsWith('scc'))
    .sort()
    .reverse();
  const tokujou = files
    .filter((file) => file.startsWith('scb'))
    .sort()
    .reverse();
  return [...houou, ...tokujou];
}

/** Replayable game ids from one archive, in the order the archive lists them. */
async function idsInArchive(file: string): Promise<string[]> {
  const body = maybeGunzip(await getBuffer(ARCHIVE_BASE + file)).toString('utf8');
  const ids = [...body.matchAll(/log=([0-9a-zA-Z-]+)/g)].map((match) => match[1]!);
  return [...new Set(ids)].filter(isReplayable);
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

/** Hands in a log, counted without parsing it: one `<INIT>` per hand. */
export function countHands(xml: string): number {
  return (xml.match(/<INIT /g) ?? []).length;
}

function cachePath(id: string): string {
  return path.join(cacheDir, `${id}.mjlog`);
}

async function cachedIds(): Promise<string[]> {
  try {
    const entries = await readdir(cacheDir);
    return entries.filter((name) => name.endsWith('.mjlog')).map((name) => name.slice(0, -6));
  } catch {
    return [];
  }
}

async function cachedHandCount(): Promise<number> {
  const ids = await cachedIds();
  let hands = 0;
  for (const id of ids) {
    const raw = await readFile(cachePath(id));
    hands += countHands(maybeGunzip(raw).toString('utf8'));
  }
  return hands;
}

async function downloadLog(id: string): Promise<Buffer> {
  // `tw` picks whose perspective the viewer opens in. It changes nothing in the payload, but
  // find.cgi refuses the request without it.
  const raw = await getBuffer(`${LOG_BASE}${id}&tw=0`, `https://tenhou.net/3/?log=${id}`);
  if (raw.length < 64) throw new Error(`Log ${id} came back empty (${raw.toString('utf8')})`);
  return raw;
}

// ---------------------------------------------------------------------------
// Fetch loop
// ---------------------------------------------------------------------------

interface Progress {
  hands: number;
  games: number;
  failures: number;
}

/**
 * Download `ids` into the cache until `targetHands` is reached.
 *
 * Workers pull from a shared cursor so a slow response never leaves the other worker idle, and the
 * whole loop stops as soon as the target is met — the last archive is usually only half consumed.
 */
async function fillCache(ids: string[], targetHands: number, progress: Progress): Promise<void> {
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (progress.hands < targetHands) {
      const index = cursor++;
      if (index >= ids.length) return;
      const id = ids[index]!;
      try {
        const raw = await downloadLog(id);
        await writeFile(cachePath(id), raw);
        progress.hands += countHands(maybeGunzip(raw).toString('utf8'));
        progress.games++;
      } catch (error) {
        progress.failures++;
        // A handful of ids in every archive are no longer retrievable. That is normal and not
        // worth failing the run over; the loop simply moves on to the next id.
        if (progress.failures % 25 === 0) {
          console.warn(`  ${String(progress.failures)} logs unavailable so far (${String(error)})`);
        }
      }
      await sleep(DELAY_MS);
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
}

// ---------------------------------------------------------------------------
// Sample
// ---------------------------------------------------------------------------

/**
 * What a game exercises, as a set of coarse feature tags.
 *
 * Read straight off the XML with regexes rather than the parser: this runs over the whole cache to
 * pick a sample, the tags only need to be *discriminating* rather than exact, and keeping the
 * selection independent of `test/corpus/mjlog.ts` means a parser bug cannot quietly choose a sample
 * that avoids the code it broke.
 */
function featuresOf(xml: string): Set<string> {
  const tags = new Set<string>();

  for (const [, raw] of xml.matchAll(/<N who="\d" m="(\d+)" ?\/>/g)) {
    const m = Number.parseInt(raw!, 10);
    if ((m & 0x04) !== 0) tags.add('chi');
    else if ((m & 0x08) !== 0) tags.add('pon');
    else if ((m & 0x10) !== 0) tags.add('shouminkan');
    else tags.add((m & 0x03) === 0 ? 'ankan' : 'daiminkan');
  }

  if (/<REACH /.test(xml)) tags.add('riichi');
  if (/<DORA /.test(xml)) tags.add('kan-dora');
  if (/doraHaiUra=/.test(xml)) tags.add('ura');
  if (/paoWho=/.test(xml)) tags.add('pao');
  if (/<AGARI[^>]*yakuman="/.test(xml)) tags.add('yakuman');
  if (/<AGARI[^>]*\/><AGARI/.test(xml.replace(/\s+/g, ' ').replace(/ \/>/g, '/>'))) {
    tags.add('double-ron');
  }

  // Yaku that only occur in a state the engine has to track: ippatsu, chankan, rinshan, haitei,
  // houtei, double riichi, chiitoitsu, and the closed yakuman shapes.
  for (const [, list] of xml.matchAll(/yaku="([\d,]+)"/g)) {
    const ids = list!.split(',').filter((_unused, index) => index % 2 === 0);
    for (const [id, name] of [
      ['2', 'ippatsu'],
      ['3', 'chankan'],
      ['4', 'rinshan'],
      ['5', 'haitei'],
      ['6', 'houtei'],
      ['21', 'double-riichi'],
      ['22', 'chiitoitsu'],
    ] as const) {
      if (ids.includes(id)) tags.add(name);
    }
  }

  for (const [, type] of xml.matchAll(/<RYUUKYOKU[^>]*type="(\w+)"/g)) tags.add(`draw:${type!}`);
  if (/<RYUUKYOKU(?![^>]*type=)/.test(xml)) tags.add('draw:exhaustive');
  if (/owari=/.test(xml)) tags.add('game-end');

  return tags;
}

/**
 * Refresh the committed PR sample from the cache.
 *
 * Chosen for **coverage, not recency**: a greedy pass keeps a game whenever it exercises something
 * no game already kept does — a chankan, an abortive draw, a double ron — and only then tops up to
 * `count` with the oldest remaining ids. A dozen arbitrary games are almost all ordinary hands, and
 * a PR gate made of ordinary hands does not notice when the interesting paths break.
 *
 * Written as plain XML rather than gzip: the sample is the one part of the corpus a human ever
 * reads, and a reviewer chasing a conformance failure should be able to open the log in the diff.
 * The cache stays gzipped, so the loader's decompression path is still exercised by the full run.
 *
 * Deterministic given a cache, so re-running does not churn the committed files.
 */
async function writeSample(count: number): Promise<void> {
  const ids = (await cachedIds()).sort();
  if (ids.length === 0) throw new Error('Cache is empty — fetch before building a sample');

  const covered = new Set<string>();
  const chosen: string[] = [];
  const rest: string[] = [];
  for (const id of ids) {
    const xml = maybeGunzip(await readFile(cachePath(id))).toString('utf8');
    const novel = [...featuresOf(xml)].filter((tag) => !covered.has(tag));
    if (novel.length > 0 && chosen.length < count) {
      for (const tag of novel) covered.add(tag);
      chosen.push(id);
    } else {
      rest.push(id);
    }
  }
  const selected = [...chosen, ...rest.slice(0, Math.max(0, count - chosen.length))].sort();

  await mkdir(sampleDir, { recursive: true });
  for (const existing of await readdir(sampleDir)) {
    if (existing.endsWith('.xml')) await rm(path.join(sampleDir, existing));
  }

  let hands = 0;
  for (const id of selected) {
    const xml = maybeGunzip(await readFile(cachePath(id))).toString('utf8');
    await writeFile(path.join(sampleDir, `${id}.xml`), `${xml.trimEnd()}\n`, 'utf8');
    hands += countHands(xml);
  }
  console.log(`Sample: ${String(selected.length)} games, ${String(hands)} hands → ${sampleDir}`);
  console.log(`Covers: ${[...covered].sort().join(', ')}`);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function intArg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = Number.parseInt(process.argv[index + 1] ?? '', 10);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} needs a positive integer`);
  return value;
}

async function main(): Promise<void> {
  await mkdir(cacheDir, { recursive: true });

  if (process.argv.includes('--stats')) {
    const ids = await cachedIds();
    console.log(`${String(ids.length)} games, ${String(await cachedHandCount())} hands cached`);
    return;
  }

  if (process.argv.includes('--sample')) {
    await writeSample(intArg('sample', 12));
    return;
  }

  const targetHands = intArg('hands', DEFAULT_HANDS);
  const progress: Progress = { hands: await cachedHandCount(), games: 0, failures: 0 };
  console.log(`Cache holds ${String(progress.hands)} hands; target ${String(targetHands)}`);
  if (progress.hands >= targetHands) return;

  const have = new Set(await cachedIds());
  const archives = await listArchives();
  console.log(`${String(archives.length)} archives available`);

  for (const archive of archives) {
    if (progress.hands >= targetHands) break;
    const ids = (await idsInArchive(archive)).filter((id) => !have.has(id));
    if (ids.length === 0) continue;
    await fillCache(ids, targetHands, progress);
    console.log(
      `${archive}: ${String(progress.hands)}/${String(targetHands)} hands ` +
        `(${String(progress.games)} games fetched, ${String(progress.failures)} unavailable)`,
    );
  }

  if (progress.hands < targetHands) {
    throw new Error(
      `Exhausted every archive at ${String(progress.hands)} hands. Tenhou only keeps a rolling ` +
        `window of logs, so a larger target needs the cache topped up over several days.`,
    );
  }
  console.log(`Done: ${String(progress.hands)} hands cached in ${cacheDir}`);
}

await main();
