// @ts-check
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Lint configuration.
 *
 * Type-aware linting is enabled (`recommendedTypeChecked`). It is slower than
 * syntactic linting, and worth it: the highest-value rules here --
 * no-floating-promises, no-misused-promises, await-thenable -- are impossible
 * to implement without type information, and every one of them catches a
 * defect class that is both common in generated async code and invisible in
 * review.
 *
 * A dropped promise rejection in the analytics path would surface as an
 * unhandled rejection that kills the process. That is precisely the failure
 * mode this configuration exists to prevent.
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'coverage/**', 'node_modules/**'],
  },

  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      /* --- Correctness: these are errors, not preferences --- */

      // An un-awaited promise silently swallows failures.
      '@typescript-eslint/no-floating-promises': 'error',
      // Passing an async function where a void callback is expected means
      // rejections escape the caller entirely.
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'warn',

      /* `any` erases every guarantee the strict compiler provides. Warned
         rather than errored so that genuinely untyped third-party boundaries
         can be handled explicitly instead of silently suppressed. */
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',
      '@typescript-eslint/no-unsafe-call': 'warn',
      '@typescript-eslint/no-unsafe-return': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',

      /* Unused code is dead weight; `_`-prefixed names are an explicit,
         reviewable statement of intent to discard. */
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
        },
      ],

      /* Type-only imports must be marked so `verbatimModuleSyntax` can erase
         them cleanly and they never appear in the emitted require graph. */
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],

      /* --- Security-adjacent --- */
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      '@typescript-eslint/no-implied-eval': 'error',

      /* Structured logging only. A stray console.log bypasses the log
         pipeline: no correlation id, no level, no redaction of secrets. */
      'no-console': ['error', { allow: ['error'] }],

      /* --- Consistency --- */
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error',
      curly: ['error', 'multi-line'],
    },
  },

  /* Entrypoints and CLI scripts legitimately write to stdout: they run before
     the logger exists, or their entire purpose is terminal output. */
  {
    files: [
      'src/index.ts',
      'src/worker.ts',
      'src/infrastructure/db/migrate.ts',
      'src/infrastructure/db/seed.ts',
    ],
    rules: {
      'no-console': 'off',
    },
  },

  /* Tests may use non-null assertions on fixtures the test itself constructed;
     defensive narrowing there adds noise without adding safety. */
  {
    files: ['src/**/*.test.ts', 'src/testing/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
    },
  },

  /* Config files are not part of the typed program. */
  {
    files: ['eslint.config.js', 'vitest.config.ts'],
    ...tseslint.configs.disableTypeChecked,
  },
);
