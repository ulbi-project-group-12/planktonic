import { useWorkspaceListMembers } from '@/shared/api';

/** Workspace members as a small user directory: userId → display name for messages and rosters. */
export function useWorkspaceMembers(slug: string) {
  return useWorkspaceListMembers(slug);
}
