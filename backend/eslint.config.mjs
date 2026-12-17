// @ts-check
import tseslint from 'typescript-eslint';

/**
 * Lint rules for src/. The legacy JavaScript in server.js, lib/ and test/ is
 * deliberately not linted: it is being replaced phase by phase, and a
 * thousand style findings on code that already works would bury the one rule
 * here that matters.
 *
 * That rule is the collection guard. Tenant isolation holds only while every
 * Firestore access goes through a repository that cannot exist without a
 * business_id. The guard makes a bypass visible in review instead of silent.
 */
export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'test/**',
      'lib/**',
      'server.js',
      'seed.js',
      'backfill-jobs.js',
      'eslint.config.mjs',
    ],
  },
  {
    files: ['src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='collection']",
          message:
            "Firestore collections are reachable only from a repository. Extend TenantRepository instead: it cannot be constructed without a business_id, which is what keeps one business out of another business's data.",
        },
      ],
      '@typescript-eslint/explicit-function-return-type': [
        'error',
        { allowExpressions: true, allowTypedFunctionExpressions: true },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    // The repository layer and the Firestore handle are the exceptions, by
    // design. Everything else routes through them.
    files: ['src/**/*.repository.ts', 'src/platform/db/**/*.ts'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
  {
    // Domain code must stay pure. Invoice arithmetic that reads the wall clock
    // cannot be tested, and a pro-rata tax split that changes with the time of
    // day is a bug nobody reproduces. Platform code is exempt: a log line is
    // supposed to know what time it is.
    files: ['src/domains/**/*.ts'],
    ignores: ['src/domains/**/*.test.ts'],
    rules: {
      // A later block replaces no-restricted-syntax rather than merging into
      // it, so the collection guard is restated here. Dropping it would make
      // src/domains the one place Firestore is reachable directly, which is
      // exactly the hole the guard exists to close.
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='collection']",
          message:
            "Firestore collections are reachable only from a repository. Extend TenantRepository instead: it cannot be constructed without a business_id, which is what keeps one business out of another business's data.",
        },
        {
          selector: "NewExpression[callee.name='Date']",
          message:
            'Pass a clock in rather than reading the wall clock inside a calculation, so invoice arithmetic stays testable.',
        },
        {
          selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message:
            'Pass a clock in rather than reading the wall clock inside a calculation, so invoice arithmetic stays testable.',
        },
      ],
    },
  },
  {
    // Test code and test doubles. node:test's describe and it return promises
    // the runner owns, and a fake Firestore is allowed to look like Firestore.
    files: ['src/**/*.test.ts', 'src/**/fake-*.ts'],
    rules: {
      'no-restricted-syntax': 'off',
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
    },
  },
);
