'use client';

import { useQueryClient } from '@tanstack/react-query';
import { getAuthMeQueryKey, getSessionGeneration, useUsersUpdateMe } from '@/shared/api';
import { useApplyProfileLocale } from './use-apply-profile-locale';

/**
 * PATCH /api/users/me with a new language (UL-451): the profile keeps it for every device and
 * for letters, and this page switches to it at once. An answer that arrives after sign-out (or a
 * sign-in as someone else) is dropped: it must not refill the cache or the cookies with the
 * previous account's profile.
 */
export function useSaveLocale() {
  const queryClient = useQueryClient();
  const apply = useApplyProfileLocale();
  return useUsersUpdateMe({
    mutation: {
      onMutate: () => ({ generation: getSessionGeneration() }),
      onSuccess: async (me, _variables, sent) => {
        if (sent.generation !== getSessionGeneration()) return;
        const queryKey = getAuthMeQueryKey();
        // A GET /api/auth/me in flight would land after this and overwrite the patch.
        await queryClient.cancelQueries({ queryKey });
        if (sent.generation !== getSessionGeneration()) return;
        queryClient.setQueryData(queryKey, me);
        apply(me.locale);
      },
    },
  });
}
