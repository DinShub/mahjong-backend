/**
 * Emit `dist-contracts/` — the published form of `src/contracts/`.
 *
 *   npm run emit:contracts     write dist-contracts/
 *   npm run check:contracts    emit to a temp dir and fail if dist-contracts/ differs
 *
 * Output layout:
 *
 *   dist-contracts/
 *   ├── README.md        generated banner
 *   ├── index.d.ts       declaration entry point (re-exports types/)
 *   ├── types/*.d.ts     per-module declarations, from tsc
 *   ├── src/*.ts         the canonical TypeScript sources — what the frontend syncs
 *   ├── schemas.json     JSON Schema for every entry of SCHEMA_REGISTRY
 *   └── manifest.json    sha256 per file + a combined hash, for the CI drift check
 *
 * The frontend syncs the *sources* (not just the declarations) because both sides validate with
 * the same zod schemas at runtime — a `.d.ts` alone would give the client types but no validator.
 * The declarations and JSON Schema are emitted alongside for non-TypeScript consumers.
 *
 * Output must be byte-deterministic: no timestamps, no absolute paths, sorted keys. The drift
 * check compares hashes.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { PROTOCOL_VERSION } from '../src/contracts/protocol.js';
import { SCHEMA_REGISTRY } from '../src/contracts/schemas.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const contractsSrc = path.join(repoRoot, 'src', 'contracts');
const outDir = path.join(repoRoot, 'dist-contracts');

const README = `# dist-contracts

**Generated — do not edit.** Produced by \`npm run emit:contracts\` in the backend repo from
\`src/contracts/\`, which is the source of truth for the FE/BE contract.

| Path | What |
|------|------|
| \`src/\` | Canonical TypeScript sources. The frontend's \`npm run sync:contracts\` copies these. |
| \`types/\` | Per-module \`.d.ts\`, for consumers that only need declarations. |
| \`index.d.ts\` | Declaration entry point. |
| \`schemas.json\` | JSON Schema (draft 2020-12) for every wire type. |
| \`manifest.json\` | sha256 per file plus a combined \`contractsHash\`, used by the CI drift check. |

Changing the protocol means editing \`backend/src/contracts/\`, re-running \`emit:contracts\`,
committing the result, and re-running \`sync:contracts\` in the frontend.
`;

async function listSourceFiles(): Promise<string[]> {
  const entries = await readdir(contractsSrc, { withFileTypes: true });
  return entries
    .filter(
      (entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts'),
    )
    .map((entry) => entry.name)
    .sort();
}

function emitDeclarations(target: string): void {
  const require = createRequire(import.meta.url);
  const tsc = require.resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.contracts.json', '--outDir', target], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}

function buildJsonSchemas(): string {
  const schemas: Record<string, unknown> = {};
  for (const name of Object.keys(SCHEMA_REGISTRY).sort()) {
    const schema = SCHEMA_REGISTRY[name as keyof typeof SCHEMA_REGISTRY];
    schemas[name] = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  }
  return `${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, schemas }, null, 2)}\n`;
}

async function sha256OfTree(dir: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const relative = path.relative(dir, full).split(path.sep).join('/');
      if (relative === 'manifest.json') continue;
      const contents = await readFile(full);
      hashes[relative] = createHash('sha256').update(contents).digest('hex');
    }
  };
  await walk(dir);
  return hashes;
}

async function emitInto(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
  await mkdir(path.join(target, 'src'), { recursive: true });

  for (const file of await listSourceFiles()) {
    await cp(path.join(contractsSrc, file), path.join(target, 'src', file));
  }

  emitDeclarations(path.join(target, 'types'));

  const declarationEntry = (await listSourceFiles())
    .filter((file) => file !== 'index.ts')
    .map((file) => `export * from './types/${file.replace(/\.ts$/, '.js')}';`)
    .join('\n');

  await writeFile(path.join(target, 'index.d.ts'), `${declarationEntry}\n`, 'utf8');
  await writeFile(path.join(target, 'schemas.json'), buildJsonSchemas(), 'utf8');
  await writeFile(path.join(target, 'README.md'), README, 'utf8');

  const files = await sha256OfTree(target);
  const contractsHash = createHash('sha256')
    .update(
      Object.entries(files)
        .map(([name, hash]) => `${name}:${hash}`)
        .join('\n'),
    )
    .digest('hex');

  const manifest = `${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, contractsHash, files }, null, 2)}\n`;
  await writeFile(path.join(target, 'manifest.json'), manifest, 'utf8');
}

async function readManifestHash(dir: string): Promise<string | null> {
  try {
    const raw = await readFile(path.join(dir, 'manifest.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && 'contractsHash' in parsed) {
      const hash = parsed.contractsHash;
      return typeof hash === 'string' ? hash : null;
    }
    return null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check');

  if (!check) {
    await emitInto(outDir);
    const hash = await readManifestHash(outDir);
    console.log(
      `emitted dist-contracts/ (protocol v${PROTOCOL_VERSION}, hash ${hash?.slice(0, 12)}…)`,
    );
    return;
  }

  const temp = mkdtempSync(path.join(tmpdir(), 'mahjong-contracts-'));
  try {
    await emitInto(temp);
    const [expected, actual] = await Promise.all([
      readManifestHash(temp),
      readManifestHash(outDir),
    ]);

    if (actual === null) {
      console.error('dist-contracts/ is missing or has no manifest. Run: npm run emit:contracts');
      process.exitCode = 1;
      return;
    }
    if (expected !== actual) {
      const [expectedFiles, actualFiles] = await Promise.all([
        sha256OfTree(temp),
        sha256OfTree(outDir),
      ]);
      const names = [
        ...new Set([...Object.keys(expectedFiles), ...Object.keys(actualFiles)]),
      ].sort();
      console.error('dist-contracts/ is stale. Run: npm run emit:contracts\n');
      for (const name of names) {
        if (expectedFiles[name] !== actualFiles[name]) {
          const state =
            actualFiles[name] === undefined
              ? 'missing'
              : expectedFiles[name] === undefined
                ? 'unexpected'
                : 'changed';
          console.error(`  ${state.padEnd(10)} ${name}`);
        }
      }
      process.exitCode = 1;
      return;
    }
    console.log(`dist-contracts/ is up to date (hash ${actual.slice(0, 12)}…)`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

await main();
