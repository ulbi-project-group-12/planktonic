import type { InviteRole } from '@app/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { getInviteListQueryKey, inviteCreate } from '@/shared/api';

export function useCreateInvite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ workspaceSlug, role }: { workspaceSlug: string; role: InviteRole }) =>
      inviteCreate(workspaceSlug, { role }),
    onSettled: (_invite, _error, { workspaceSlug }) =>
      queryClient.invalidateQueries({ queryKey: getInviteListQueryKey(workspaceSlug) }),
  });
}
