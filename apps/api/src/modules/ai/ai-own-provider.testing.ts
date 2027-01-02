import type { AiOwnProviders, OwnProvider } from './ai-own-provider.js';

/** For tests of a model chain: no workspace has an own provider, or every one has `own`. */
export function ownProvidersStub(own: OwnProvider | null = null): AiOwnProviders {
  const stub: Pick<AiOwnProviders, 'find' | 'confirm'> = {
    find: () => Promise.resolve(own),
    confirm: () => Promise.resolve(),
  };
  return stub as AiOwnProviders;
}
