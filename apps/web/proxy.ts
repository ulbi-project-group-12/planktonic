// Routing only: the handler lives in the FSD `_app` layer. The matcher must be a literal here.
export { appRootProxy as proxy } from '@/_app/app-root';

export const config = { matcher: '/' };
