/**
 * Aliases of the real UL-146 shapes so entity consumers keep one import point.
 * `ProjectSummary` is the api's ProjectResponse; `CreateProjectRequest` is the generated
 * request body (the contract's parsed type marks `description` required through .default).
 */
export type { ProjectResponse as ProjectSummary } from '@app/contracts';
export type { ProjectCreateBody as CreateProjectRequest } from '@/shared/api';
