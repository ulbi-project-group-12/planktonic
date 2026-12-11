import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getWorkspaceListQueryKey, inviteAccept, invitePreview } from '@/shared/api';

// The token stays in this tab's memory and in request bodies only (UL-477); the cache key holds
// it so a second invitation opened in the same tab is not answered from the first one's entry.
const invitePreviewKey = (token: string) => ['invitePreview', token] as const;

/** The invitation's details. A POST because the token may travel only in a body, never a URL. */
export function useInvite(token: string) {
  return useQuery({
    queryKey: invitePreviewKey(token),
    queryFn: ({ signal }) => invitePreview({ token }, { signal }),
    retry: false,
  });
}

export function useAcceptInvite(token: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => inviteAccept({ token }),
    onSuccess: (result) => {
      if (result.outcome !== 'joined') return;
      queryClient.removeQueries({ queryKey: invitePreviewKey(token) });
      return queryClient.invalidateQueries({ queryKey: getWorkspaceListQueryKey() });
    },
  });
}
