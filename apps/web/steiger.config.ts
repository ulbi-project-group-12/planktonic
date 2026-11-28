import fsd from '@feature-sliced/steiger-plugin';
import { defineConfig } from 'steiger';

// steiger-plugin 0.8.1 ships types that import @steiger/toolkit without depending on it, so its
// configs resolve to an error type; steiger's own config type (defineConfig's parameter) restores it.
const recommended = fsd.configs.recommended as unknown as Parameters<typeof defineConfig>[0];

export default defineConfig([
  ...recommended,
  {
    // The FSD Next.js guide renames app/pages to _app/_pages so they cannot clash with Next's
    // routing folders (D-17); @feature-sliced/filesystem maps them, but this rule compares raw names.
    files: ['./src/_app/**', './src/_pages/**'],
    rules: { 'fsd/typo-in-layer-name': 'off' },
  },
  {
    // entities/project is scaffolded for UL-219 stage B: only the sidebar consumes useProjects
    // until stage C adds the create form (useCreateProject) and stage D the project page
    // (useProject). The slice is the FSD-canonical home for them, so merging it into the
    // sidebar would be the wrong fix.
    files: ['./src/entities/project/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
]);
