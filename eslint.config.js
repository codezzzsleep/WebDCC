import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.artifacts/**',
      '**/node_modules/**',
      '**/schema/**',
      'fixtures/**',
      'android/**', // Native Android and its archived QA use an independent workflow.
      '.webdcc/**',
      'packages/web/dist/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    // Incremental adoption: new management/execution services and build configs.
    // Add changed legacy modules here after addressing their own async findings.
    files: [
      'packages/server/src/{resources,control-api,tasks,scheduler}/**/*.ts',
      'scripts/build-server.ts',
      '*.config.ts',
      'packages/web/vite.config.ts',
    ],
    languageOptions: {
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
        project: [
          './packages/server/tsconfig.json',
          './tsconfig.scripts.json',
          './packages/web/tsconfig.node.json',
        ],
      },
    },
    rules: {
      // Await/return the promise or handle rejection. Intentional detached work
      // needs a local disable with its ownership/error-handling rationale;
      // `void` alone does not handle rejection.
      '@typescript-eslint/no-floating-promises': ['error', { checkThenables: true, ignoreVoid: false }],
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
);
