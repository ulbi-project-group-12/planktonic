import { AdminWorkspacesQuerySchema } from '@app/contracts';
import type { AdminWorkspacesParams } from '@/shared/api';
import { getApiIssues, hasApiStatus } from '@/shared/api';

export const WORKSPACE_SORTS = ['newest', 'name', 'members', 'storage'] as const;
export type WorkspaceSort = (typeof WORKSPACE_SORTS)[number];

export interface WorkspacesView {
  text: string;
  q: string | undefined;
  /** The `datetime-local` fields, as typed. */
  from: string;
  to: string;
  /** The period last applied, ISO instants. */
  createdFrom: string | undefined;
  createdTo: string | undefined;
  sort: WorkspaceSort;
}

export const DEFAULT_VIEW: WorkspacesView = {
  text: '',
  q: undefined,
  from: '',
  to: '',
  createdFrom: undefined,
  createdTo: undefined,
  sort: 'newest',
};

/** A filled field that is no date stays as typed, for the contract to refuse, not dropped. */
const toIso = (local: string): string | undefined => {
  if (local === '') return undefined;
  const parsed = new Date(local);
  return Number.isNaN(parsed.getTime()) ? local : parsed.toISOString();
};

/** The fields as the api's period, or `null` for one the api would refuse. */
export function periodOf(
  from: string,
  to: string,
): { createdFrom: string | undefined; createdTo: string | undefined } | null {
  const period = { createdFrom: toIso(from), createdTo: toIso(to) };
  // The contract decides: a year past 9999, which a browser lets through, is not for the api.
  return AdminWorkspacesQuerySchema.safeParse(period).success ? period : null;
}

export function workspacesParams(view: WorkspacesView): AdminWorkspacesParams {
  return {
    ...(view.q === undefined ? {} : { q: view.q }),
    ...(view.createdFrom === undefined ? {} : { createdFrom: view.createdFrom }),
    ...(view.createdTo === undefined ? {} : { createdTo: view.createdTo }),
    sort: view.sort,
  };
}

export const isFiltered = (view: WorkspacesView) =>
  view.q !== undefined || view.createdFrom !== undefined || view.createdTo !== undefined;

/** The api's 400 for a cursor it does not take: the list has to be read from the start. */
export const isStaleCursor = (error: unknown) =>
  hasApiStatus(error, 400) && getApiIssues(error).some((issue) => issue.path === 'cursor');
