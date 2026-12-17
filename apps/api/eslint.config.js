import { nest } from '@app/config/eslint';
import { globalIgnores } from 'eslint/config';

const WAIT_MESSAGE =
  'Give the wait a deadline: waitFor() or WAIT from test/integration/support/wait.ts, or explicit ' +
  '{ timeout, interval }. The 1000 ms default fails under load (UL-470).';

// dist-worker: the worker's `pnpm dev` build (tsconfig.worker-dev.json), next to dist.
export default [
  globalIgnores(['dist-worker/**']),
  ...nest({ tsconfigRootDir: import.meta.dirname }),
  // Integration waits (UL-470). The preset sets no no-restricted-syntax for test files, so this
  // block, limited to test/integration, replaces no layering rule (packages/config/README.md).
  {
    files: ['test/integration/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...['vi.waitFor', 'expect.poll'].flatMap((call) => {
          const [object, property] = call.split('.');
          const callee = `CallExpression[callee.object.name='${object}'][callee.property.name='${property}']`;
          return [
            {
              selector: `${callee}[arguments.length<2]`,
              message: `${call} without options waits only 1000 ms. ${WAIT_MESSAGE}`,
            },
            {
              // `{ interval: 25 }` or `{}` keeps the 1000 ms default; a spread (`...WAIT`) may
              // carry the timeout, so it passes.
              selector: `${callee} > ObjectExpression:not(:has(> Property[key.name='timeout'])):not(:has(> SpreadElement))`,
              message: `${call} options without a timeout still wait only 1000 ms. ${WAIT_MESSAGE}`,
            },
          ];
        }),
      ],
    },
  },
];
