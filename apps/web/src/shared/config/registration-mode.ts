import { type RegistrationMode, SignInOptionsResponseSchema } from '@app/contracts';
// Direct import for the reason given in sign-in-providers.ts.
import { authSignInOptions } from '../api/generated/api';
import { apiOrigin, cachedAnswer } from './server-api-cache';

// Shorter than the providers' minute: an admin who closes registration looks at the page next.
const options = cachedAnswer(async () => {
  const raw = await authSignInOptions({
    serverOrigin: apiOrigin(),
    timeoutMs: 3_000,
    cache: 'no-store',
  });
  return SignInOptionsResponseSchema.safeParse(raw).data;
}, 15_000);

/** Tests only. */
export const resetRegistrationModeCache = () => {
  options.reset();
};

/**
 * Who may register (UL-962), for what a page offers; the api decides about every registration
 * itself. `undefined` when the api did not say: the page then offers the form.
 */
export async function getRegistrationMode(): Promise<RegistrationMode | undefined> {
  return (await options.load())?.registration;
}
