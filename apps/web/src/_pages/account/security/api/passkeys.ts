import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PasskeyRegistrationCredential, PasskeyReauthentication } from '@app/contracts';
import {
  type PublicKeyCredentialCreationOptionsJSON,
  startRegistration,
} from '@simplewebauthn/browser';
import {
  authPasskeyDelete,
  authPasskeyRegister,
  authPasskeyRegistrationOptions,
  getAuthPasskeyListQueryKey,
  useAuthPasskeyList,
} from '@/shared/api';

export function usePasskeys() {
  return useAuthPasskeyList();
}

function useInvalidatePasskeys() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: getAuthPasskeyListQueryKey() });
}

/** Thrown when the browser's prompt fails; `cause` is the browser's error. */
export class PasskeyCeremonyError extends Error {
  constructor(cause: unknown) {
    super('Passkey registration ceremony failed', { cause });
    this.name = 'PasskeyCeremonyError';
  }
}

/**
 * Adds a passkey (UL-531): the re-authentication buys a single-use challenge, the browser creates
 * the key, the api stores it.
 */
export function useAddPasskey() {
  const invalidate = useInvalidatePasskeys();
  return useMutation({
    mutationFn: async (proof: PasskeyReauthentication) => {
      const { options } = await authPasskeyRegistrationOptions(proof);
      let credential: PasskeyRegistrationCredential;
      try {
        // The contract's shape is the WebAuthn JSON form the library takes.
        credential = (await startRegistration({
          optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
        })) as PasskeyRegistrationCredential;
      } catch (error) {
        throw new PasskeyCeremonyError(error);
      }
      return authPasskeyRegister({ credential });
    },
    onSettled: invalidate,
  });
}

export function useRemovePasskey() {
  const invalidate = useInvalidatePasskeys();
  return useMutation({
    mutationFn: ({ id, proof }: { id: string; proof: PasskeyReauthentication }) =>
      authPasskeyDelete(id, proof),
    onSettled: invalidate,
  });
}
