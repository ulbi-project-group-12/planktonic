// Routing only: the logic lives in the FSD `_app` layer. `config` must stay in this file,
// where Next.js reads it statically.
export { landingLocaleProxy as proxy } from '@/_app/proxy';

// Only the landing is bilingual; every other route skips the proxy.
export const config = { matcher: '/' };
