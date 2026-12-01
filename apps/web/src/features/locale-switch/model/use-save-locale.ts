'use client';

import { useQueryClient } from '@tanstack/react-query';
import { getAuthMeQueryKey, useUsersUpdateMe } from '@/shared/api';
import { useApplyProfileLocale } from './use-apply-profile-locale';

/**
 * PATCH /api/users/me with a new language (UL-451): the profile keeps it for every device and
 * for letters, and this page switches to it at once.
 */
export function useSaveLocale() {
  const queryClient = useQueryClient();
  const apply = useApplyProfileLocale();
  return useUsersUpdateMe({
    mutation: {
      onSuccess: async (me) => {
        const queryKey = getAuthMeQueryKey();
        // A GET /api/auth/me in flight would land after this and overwrite the patch.
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData(queryKey, me);
        apply(me.locale);
      },
    },
  });
}
