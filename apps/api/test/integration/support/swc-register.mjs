// Lets a child `node` process run the api's TypeScript sources (UL-255: the worker-shutdown spec
// starts a real worker process and stops it with SIGTERM). Node's own type stripping cannot run
// them: Nest needs decorators and their metadata. So .ts files are compiled with @swc/core, with
// the same options as unplugin-swc in vitest, and `./x.js` imports fall back to `./x.ts`.
//
//   node --import ./test/integration/support/swc-register.mjs <entry>.ts
import { register } from 'node:module';

register('./swc-hooks.mjs', import.meta.url);
