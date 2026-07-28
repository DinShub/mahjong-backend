// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * `contracts/` is the source of truth for the FE/BE contract and gets emitted to the frontend.
 * It must stay dependency-free: zod and its own siblings, nothing else. See docs/06-backend.md §1.
 */
const contractsImportGuard = {
  patterns: [
    {
      // Anything that is neither `zod` nor a `./sibling.js`. Type-only imports count too:
      // a type from `modules/` is just as unresolvable once the folder is copied.
      regex: '^(?!zod$)(?!\\./).+',
      message:
        'contracts/ must import nothing but zod and its own siblings — it is emitted to the frontend.',
      allowTypeImports: false,
    },
  ],
};

export default tseslint.config(
  {
    ignores: ['dist/**', 'dist-contracts/**', 'coverage/**', 'node_modules/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        // Plain-JS files that no tsconfig covers; let the default project handle them.
        projectService: { allowDefaultProject: ['eslint.config.mjs', 'scripts/*.mjs'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { fixStyle: 'separate-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      'no-console': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },
  {
    // Nest injects via decorator metadata, so constructor parameter types must be value imports.
    files: [
      'src/**/*.module.ts',
      'src/**/*.controller.ts',
      'src/**/*.gateway.ts',
      'src/**/*.service.ts',
    ],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
  {
    // Specs are not part of the emitted folder, so they may import vitest and node builtins.
    files: ['src/contracts/**/*.ts'],
    ignores: ['src/contracts/**/*.spec.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', contractsImportGuard],
    },
  },
  {
    files: ['scripts/**/*.ts', 'vitest.config.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // Plain JS: tooling scripts and this config. Type-aware rules have no types to work with.
    files: ['**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
    rules: {
      'no-console': 'off',
    },
  },
  {
    files: ['**/*.spec.ts', 'test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
    },
  },
  prettier,
);
