import { base } from '@app/config/eslint';

export default [
  { ignores: ['playwright-report/**', 'test-results/**', 'playwright/.auth/**'] },
  ...base({ tsconfigRootDir: import.meta.dirname }),
];
