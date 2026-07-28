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
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts', 'src/**/index.ts', 'src/**/*.spec.ts'],
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 70,
        branches: 70,
        // The contract is the one thing both repos depend on; hold it to a higher bar.
        // The engine's own ≥95% gate lands with M1.
        'src/contracts/**': {
          lines: 90,
          statements: 90,
          functions: 90,
          branches: 85,
        },
      },
    },
  },
});
