import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * `contracts/` is emitted into the frontend repo verbatim, so anything it imports must exist
 * there too. zod and its own siblings — nothing else, ever.
 *
 * ESLint enforces this as well (`@typescript-eslint/no-restricted-imports` in eslint.config.mjs);
 * this test is the belt to that braces, and it fails without needing the linter to run.
 */
const contractsDir = fileURLToPath(new URL('.', import.meta.url));

const ALLOWED_PACKAGES = new Set(['zod']);

const IMPORT_PATTERN = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/g;
const BARE_IMPORT_PATTERN = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_PATTERN = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_PATTERN = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

async function contractFiles(): Promise<string[]> {
  const entries = await readdir(contractsDir, { withFileTypes: true });
  return entries
    .filter(
      (entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts'),
    )
    .map((entry) => entry.name)
    .sort();
}

function specifiersOf(source: string): string[] {
  const found: string[] = [];
  for (const pattern of [
    IMPORT_PATTERN,
    BARE_IMPORT_PATTERN,
    DYNAMIC_IMPORT_PATTERN,
    REQUIRE_PATTERN,
  ]) {
    pattern.lastIndex = 0;
    let match = pattern.exec(source);
    while (match !== null) {
      if (match[1] !== undefined) found.push(match[1]);
      match = pattern.exec(source);
    }
  }
  return found;
}

describe('contracts isolation', () => {
  it('has the modules the backend doc specifies, plus the barrel', async () => {
    expect(await contractFiles()).toEqual([
      'actions.ts',
      // [M3 addition] The HTTP auth contract. `docs/06-backend.md` §1 lists five modules, all of
      // them the socket protocol; `auth.ts` is here for the same reason they are — a request shape
      // the frontend re-declares by hand is a shape that drifts.
      'auth.ts',
      'index.ts',
      // [M5 addition] Moved here from `engine/`. The replay viewer redacts on the client — seat
      // switching without a refetch — and the rule about what is secret must not exist twice.
      'project.ts',
      'protocol.ts',
      'schemas.ts',
      // [M5 addition] The HTTP contract for stats, history and replay. Same reason as `auth.ts`.
      'stats.ts',
      'tiles.ts',
      'views.ts',
    ]);
  });

  it('imports nothing but zod and its own siblings', async () => {
    for (const file of await contractFiles()) {
      const source = await readFile(path.join(contractsDir, file), 'utf8');
      for (const specifier of specifiersOf(source)) {
        const isSibling = specifier.startsWith('./');
        const isAllowedPackage = ALLOWED_PACKAGES.has(specifier);
        expect(
          isSibling || isAllowedPackage,
          `${file} imports "${specifier}", which the frontend will not have`,
        ).toBe(true);
      }
    }
  });

  it('uses explicit .js extensions so the emitted sources resolve as ESM', async () => {
    for (const file of await contractFiles()) {
      const source = await readFile(path.join(contractsDir, file), 'utf8');
      for (const specifier of specifiersOf(source)) {
        if (!specifier.startsWith('./')) continue;
        expect(
          specifier.endsWith('.js'),
          `${file} imports "${specifier}" without a .js extension`,
        ).toBe(true);
      }
    }
  });
});
