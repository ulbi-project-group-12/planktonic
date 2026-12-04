import { base } from '@app/config/eslint';
export default [
  ...base({ tsconfigRootDir: import.meta.dirname }),
  {
    // tools/**/*.mjs drive real browsers (Playwright/CDP): functions passed to
    // evaluate/addInitScript run in the page, so browser globals are referenced
    // from Node code. Node globals already come from the base block above.
    files: ['tools/**/*.mjs'],
    languageOptions: {
      globals: {
        window: 'readonly',
        document: 'readonly',
        getComputedStyle: 'readonly',
        localStorage: 'readonly',
        performance: 'readonly',
        requestAnimationFrame: 'readonly',
        MutationObserver: 'readonly',
        PerformanceObserver: 'readonly',
      },
    },
    rules: { '@typescript-eslint/no-empty-function': 'off' },
  },
];
