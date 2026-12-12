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

/**
 * Thrown when the browser's prompt fails; `cause` is the browser's error. `options` stay valid
 * (the api spends the challenge only when a key is registered), so a retry reuses them instead of
 * spending another code on a new re-authentication.
 */
export class PasskeyCeremonyError extends Error {
  readonly options: PublicKeyCredentialCreationOptionsJSON;

  constructor(cause: unknown, options: PublicKeyCredentialCreationOptionsJSON) {
    super('Passkey registration ceremony failed', { cause });
    this.name = 'PasskeyCeremonyError';
    this.options = options;
  }
}

/**
 * Adds a passkey (UL-531): the re-authentication buys a single-use challenge, the browser creates
 * the key, the api stores it. `prepared`: the options of an earlier attempt whose prompt failed.
 */
export function useAddPasskey() {
  const invalidate = useInvalidatePasskeys();
  return useMutation({
    mutationFn: async ({
      proof,
      prepared,
    }: {
      proof: PasskeyReauthentication;
      prepared?: PublicKeyCredentialCreationOptionsJSON;
    }) => {
      // The contract's shape is the WebAuthn JSON form the library takes.
      const optionsJSON =
        prepared ??
        ((await authPasskeyRegistrationOptions(proof))
          .options as PublicKeyCredentialCreationOptionsJSON);
      let credential: PasskeyRegistrationCredential;
      try {
        credential = (await startRegistration({ optionsJSON })) as PasskeyRegistrationCredential;
      } catch (error) {
        throw new PasskeyCeremonyError(error, optionsJSON);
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
