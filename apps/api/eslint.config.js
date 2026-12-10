import { nest } from '@app/config/eslint';
import { globalIgnores } from 'eslint/config';
// dist-worker: the worker's `pnpm dev` build (tsconfig.worker-dev.json), next to dist.
export default [
  globalIgnores(['dist-worker/**']),
  ...nest({ tsconfigRootDir: import.meta.dirname }),
];
