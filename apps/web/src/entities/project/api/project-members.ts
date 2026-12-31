'use client';

import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import {
  getChannelListQueryKey,
  getProjectGetByKeyQueryKey,
  getProjectListMemberCandidatesQueryKey,
  getProjectListMembersQueryKey,
  getProjectListQueryKey,
  getSessionStamp,
  getTaskListAssigneesQueryKey,
  hasApiStatus,
  useProjectAddMember,
  useProjectChangeMemberRole,
  useProjectLeave,
  useProjectListMemberCandidates,
  useProjectListMembers,
  useProjectRemoveMember,
} from '@/shared/api';
import { routes } from '@/shared/config';

function invalidateProjectMembers(queryClient: QueryClient, slug: string, key: string): void {
  // Not awaited: callers' onSuccess (closing the dialog, returning focus) must run right after
  // the mutation answer even while a slow refetch is still in flight.
  void Promise.all([
    queryClient.invalidateQueries({ queryKey: getProjectListQueryKey(slug) }),
    queryClient.invalidateQueries({ queryKey: getProjectGetByKeyQueryKey(slug, key) }),
    queryClient.invalidateQueries({ queryKey: getProjectListMembersQueryKey(slug, key) }),
    queryClient.invalidateQueries({
      queryKey: getProjectListMemberCandidatesQueryKey(slug, key),
    }),
    queryClient.invalidateQueries({ queryKey: getChannelListQueryKey(slug, key) }),
    queryClient.invalidateQueries({ queryKey: getTaskListAssigneesQueryKey(slug, key) }),
  ]);
}

export function useProjectMembers(slug: string, key: string) {
  return useProjectListMembers(slug, key);
}

/**
 * For the member screen only (UL-1106): with the blocked members when the viewer may remove them.
 * Its key starts with the key of the list above, so whatever refreshes that one refreshes both.
 */
export function useProjectMembersToManage(slug: string, key: string) {
  return useProjectListMembers(slug, key, { includeBlocked: 'true' });
}

export function useProjectMemberCandidates(slug: string, key: string, enabled = true) {
  return useProjectListMemberCandidates(slug, key, { query: { enabled } });
}

/**
 * Project membership mutations (UL-573). All six related caches refresh in `onSettled` — also
 * on 409/403/404 and a lost answer — so stale rights or rosters never stay on screen. A late
 * answer from an ended session touches neither the cache nor navigation. `networkMode: 'always'`
 * makes an offline attempt fail at once (and invalidate) instead of pausing silently.
 */
export function useAddProjectMember(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useProjectAddMember({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSettled: (_data, _error, _variables, sent) => {
        if (sent?.session === getSessionStamp()) {
          invalidateProjectMembers(queryClient, slug, key);
        }
      },
    },
  });
}

export function useChangeProjectMemberRole(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useProjectChangeMemberRole({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSettled: (_data, _error, _variables, sent) => {
        if (sent?.session === getSessionStamp()) {
          invalidateProjectMembers(queryClient, slug, key);
        }
      },
    },
  });
}

export function useRemoveProjectMember(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useProjectRemoveMember({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSettled: (_data, _error, _variables, sent) => {
        if (sent?.session === getSessionStamp()) {
          invalidateProjectMembers(queryClient, slug, key);
        }
      },
    },
  });
}

export function useLeaveProject(
  slug: string,
  key: string,
  { onLeft }: { onLeft?: () => void } = {},
) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const completeLeave = (sent: { session: string } | undefined) => {
    if (sent?.session !== getSessionStamp()) return;
    onLeft?.();
    // Redirect only while the browser is still on the members page that was left.
    const current = window.location.pathname.replace(/\/+$/, '');
    if (current.toLowerCase() === routes.projectMembers(slug, key).toLowerCase()) {
      router.replace(routes.workspace(slug));
    }
  };
  return useProjectLeave({
    mutation: {
      networkMode: 'always',
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: (_data, _variables, sent) => {
        completeLeave(sent);
      },
      // Like useLeaveChannel, a 404 means the caller is already out (removed or left in
      // another tab) or the project is gone: the goal is reached, not a failure.
      onError: (error, _variables, sent) => {
        if (hasApiStatus(error, 404)) completeLeave(sent);
      },
      onSettled: (_data, _error, _variables, sent) => {
        if (sent?.session === getSessionStamp()) {
          invalidateProjectMembers(queryClient, slug, key);
        }
      },
    },
  });
}
