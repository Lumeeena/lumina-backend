// ESLint 9 flat config, shared by graphql-server and indexer (each runs
// `eslint src ../shared/src` from its own directory and ESLint finds this file
// by walking up). It reproduces the rule set of the former .eslintrc.json
// (ESLint 8, typescript-eslint 7) exactly; see "Same rules as before" below.
const js = require('@eslint/js');
const tseslint = require('typescript-eslint');

module.exports = tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/.next/**'],
  },
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2021,
      sourceType: 'module',
    },
    linterOptions: {
      // ESLint 8 did not report unused eslint-disable comments by default.
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        // caughtErrors: 'none' was the default before typescript-eslint 8.
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/await-thenable': 'off',
      '@typescript-eslint/prefer-nullish-coalescing': 'off',
      '@typescript-eslint/prefer-optional-chain': 'off',
      'no-console': ['warn', { allow: ['warn', 'error'] }],

      // Same rules as before. The recommended sets changed between ESLint 8 /
      // typescript-eslint 7 and ESLint 9 / typescript-eslint 8; these entries
      // undo every difference so the migration changes no lint result.
      // Rules ESLint 9 dropped from eslint:recommended:
      'no-extra-semi': 'error',
      'no-inner-declarations': 'error',
      'no-mixed-spaces-and-tabs': 'error',
      // Rules typescript-eslint 8 stopped turning off for TypeScript files:
      'no-class-assign': 'error',
      'no-with': 'error',
      // ESLint 9 no longer reports `while (true)` by default:
      'no-constant-condition': ['error', { checkLoops: true }],
      // Rules newly added to the recommended sets:
      'no-constant-binary-expression': 'off',
      'no-empty-static-block': 'off',
      'no-unused-private-class-members': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      '@typescript-eslint/prefer-namespace-keyword': 'off',
      // no-var-requires was replaced by no-require-imports in the recommended
      // set; keep the old rule (existing disable comments name it).
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-var-requires': 'error',
      // ban-types was removed in typescript-eslint 8 and split into
      // no-empty-object-type, no-unsafe-function-type and
      // no-wrapper-object-types, which the recommended set enables and which
      // together cover its default list. @typescript-eslint/no-loss-of-precision
      // was removed in favour of the core no-loss-of-precision, also enabled.
    },
  },
  {
    files: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
);
