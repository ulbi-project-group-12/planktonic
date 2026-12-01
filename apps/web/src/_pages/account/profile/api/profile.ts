import { useQueryClient } from '@tanstack/react-query';
import {
  type AuthMe200,
  getAuthMeQueryKey,
  getSessionGeneration,
  useUsersUpdateMe,
} from '@/shared/api';

/**
 * The profile shown in the settings form. `AuthMe200.tz` is required by the contract, but the
 * form keeps the browser-zone fallback for a cache entry written before UL-155 landed.
 */
export type ProfileMe = Omit<AuthMe200, 'tz'> & { tz?: AuthMe200['tz'] };

/**
 * PATCH /api/users/me and the me cache. An answer that arrives after sign-out (or a sign-in as
 * someone else) does not touch the cache: it is the previous account's profile.
 */
export function useUpdateProfile() {
  const queryClient = useQueryClient();
  return useUsersUpdateMe({
    mutation: {
      onMutate: () => ({ generation: getSessionGeneration() }),
      onSuccess: async (updatedUser, _variables, sent) => {
        if (sent.generation !== getSessionGeneration()) return;
        const queryKey = getAuthMeQueryKey();

        // A GET /api/auth/me in flight would land after this and overwrite the patch.
        await queryClient.cancelQueries({ queryKey });
        if (sent.generation !== getSessionGeneration()) return;
        queryClient.setQueryData(queryKey, updatedUser);
      },
    },
  });
}
