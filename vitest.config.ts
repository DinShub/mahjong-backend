import { fileURLToPath } from 'node:url';

import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url)).replace(/\\/g, '/');

/**
 * Source is ESM+NodeNext, so imports carry explicit `.js` extensions. Each alias therefore needs a
 * `.js` → `.ts` form as well as a plain prefix form.
 */
function alias(prefix: string, dir: string) {
  return [
    { find: new RegExp(`^${prefix}/(.*)\\.js$`), replacement: `${root}${dir}/$1.ts` },
    { find: new RegExp(`^${prefix}/`), replacement: `${root}${dir}/` },
  ];
}

export default defineConfig({
  plugins: [
    // swc rather than esbuild: esbuild does not support `emitDecoratorMetadata`, which Nest's DI needs.
    swc.vite({ module: { type: 'es6' } }),
  ],
  resolve: {
    alias: [
      ...alias('@contracts', 'src/contracts'),
      ...alias('@engine', 'src/engine'),
      ...alias('@infra', 'src/infra'),
      ...alias('@modules', 'src/modules'),
    ],
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['src/**/*.spec.ts', 'test/**/*.test.ts'],
    reporters: ['default'],
    /**
     * The engine's property tests replay whole games and cross-check hundreds of hands against
     * brute-force references. That work is deterministic and bounded — the slowest cases sit around
     * 4–5 s here and two to three times that under `--coverage` on a slower machine, which is close
     * enough to vitest's 5 s default that they had started failing intermittently in CI and locally.
     *
     * So a timeout in this suite means "the machine is slow", never "the test found something", and
     * the useful setting is one generous enough that it only ever fires on a genuine hang.
     */
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts', 'src/**/index.ts', 'src/**/*.spec.ts', 'src/**/testkit.ts'],
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 70,
        branches: 70,
        // The contract is the one thing both repos depend on; hold it to a higher bar.
        'src/contracts/**': {
          lines: 90,
          statements: 90,
          functions: 90,
          branches: 85,
        },
        // The engine is the project's correctness risk. Branches sit lower than lines because a
        // fair number of them are defensive throws that only a corrupted state could reach.
        'src/engine/**': {
          lines: 95,
          statements: 95,
          functions: 95,
          branches: 90,
        },
        // The table actor is where a regression is both most likely and least visible: a bug here
        // does not fail a request, it strands four people mid-hand. Function coverage sits lower
        // than statements because the module exports a good deal of surface the gateway calls and
        // the tests reach through the actor instead.
        'src/modules/tables/**': {
          lines: 85,
          statements: 85,
          functions: 75,
          branches: 80,
        },
        // Authentication has no forgiving failure mode; every branch of it is a decision about
        // who someone is.
        'src/modules/auth/**': {
          lines: 95,
          statements: 95,
          functions: 95,
          branches: 80,
        },
      },
    },
  },
});
