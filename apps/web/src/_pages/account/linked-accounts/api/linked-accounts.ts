import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  authCompleteGithubLink,
  authStartGithubLink,
  authUnlinkGithub,
  getAuthListLinkedAccountsQueryKey,
  useAuthListLinkedAccounts,
  type AuthListLinkedAccounts200Item,
} from '@/shared/api';

export type LinkedAccount = AuthListLinkedAccounts200Item;

export function useLinkedAccounts() {
  return useAuthListLinkedAccounts({ query: {} });
}

function useInvalidateLinkedAccounts() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: getAuthListLinkedAccountsQueryKey() });
}

/**
 * POST /api/auth/github/link: the answer is the GitHub authorization address. The api also sets
 * the flow's nonce cookie on this response — before the browser leaves for GitHub.
 */
export function useStartGithubLink() {
  return useMutation({ mutationFn: () => authStartGithubLink() });
}

/** POST /api/auth/github/link/complete: the settings screen's confirmation of the linking. */
export function useCompleteGithubLink() {
  const invalidate = useInvalidateLinkedAccounts();
  return useMutation({
    mutationFn: (ticket: string) => authCompleteGithubLink({ ticket }),
    onSettled: invalidate,
  });
}

// The list reloads on failure too: a request whose answer was lost may still have removed the
// link, and the screen must show what the server has, not what the client assumes.
export function useUnlinkGithub() {
  const invalidate = useInvalidateLinkedAccounts();
  return useMutation({ mutationFn: () => authUnlinkGithub(), onSettled: invalidate });
}
