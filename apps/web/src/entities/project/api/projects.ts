import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/shared/api';
import type { CreateProjectRequest, ProjectListResponse, ProjectSummary } from '../model/types';

const projectsUrl = (slug: string) => `/api/workspaces/${encodeURIComponent(slug)}/projects`;
const projectUrl = (slug: string, key: string) => `${projectsUrl(slug)}/${encodeURIComponent(key)}`;

export const projectKeys = {
  list: (slug: string) => ['projects', slug] as const,
  detail: (slug: string, key: string) => ['projects', slug, key] as const,
};

export function listProjects(slug: string): Promise<ProjectListResponse> {
  return apiFetch<ProjectListResponse>(projectsUrl(slug));
}

export function getProject(slug: string, key: string): Promise<ProjectSummary> {
  return apiFetch<ProjectSummary>(projectUrl(slug, key));
}

export function createProject(slug: string, body: CreateProjectRequest): Promise<ProjectSummary> {
  return apiFetch<ProjectSummary>(projectsUrl(slug), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function useProjects(slug: string) {
  return useQuery({ queryKey: projectKeys.list(slug), queryFn: () => listProjects(slug) });
}

export function useProject(slug: string, key: string) {
  return useQuery({
    queryKey: projectKeys.detail(slug, key),
    queryFn: () => getProject(slug, key),
  });
}

/**
 * The created project joins the list through cache invalidation (same convention as
 * useWorkspaceCreate): the next fetch returns it, no setQueryData juggling.
 */
export function useCreateProject(slug: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateProjectRequest) => createProject(slug, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: projectKeys.list(slug) }),
  });
}
