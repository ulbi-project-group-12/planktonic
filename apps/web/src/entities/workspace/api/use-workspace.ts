import { useWorkspaceGetBySlug } from '@/shared/api';

/**
 * Workspace details (UL-146 WorkspaceDetails): name, slug, the caller's `role` and
 * `canCreateProject` — the api's answer to "may this user create a project here?".
 * `WorkspaceAccess` already fetches it, so the data is usually warm in the cache.
 */
export function useWorkspace(slug: string) {
  return useWorkspaceGetBySlug(slug);
}
