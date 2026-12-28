import { ADMIN_USERS_DEFAULT_PAGE_SIZE, ADMIN_USERS_MAX_OFFSET } from '@app/contracts';
import type { AdminUsersParams } from '@/shared/api';

export const PAGE_SIZE = ADMIN_USERS_DEFAULT_PAGE_SIZE;
/** The last page whose offset the api accepts. */
export const LAST_PAGE = Math.floor(ADMIN_USERS_MAX_OFFSET / PAGE_SIZE) + 1;

export const USER_SORTS = ['newest', 'name', 'lastActive'] as const;
export type UserSort = (typeof USER_SORTS)[number];

export interface UsersView {
  /** What the search field holds. */
  text: string;
  /** What was last searched for. */
  q: string | undefined;
  status: '' | 'active' | 'deactivated';
  emailVerified: '' | 'true' | 'false';
  twoFactor: '' | 'true' | 'false';
  sort: UserSort;
  /** From 1. */
  page: number;
}

export const DEFAULT_VIEW: UsersView = {
  text: '',
  q: undefined,
  status: '',
  emailVerified: '',
  twoFactor: '',
  sort: 'newest',
  page: 1,
};

/**
 * The first view of the list. A link of the overview carries a filter in the address (never
 * anything personal) and starts from the defaults; otherwise the list is as it was left.
 */
export function initialUsersView(
  query: { get: (name: string) => string | null },
  remembered: UsersView | undefined,
): UsersView {
  if (query.get('status') === 'deactivated') return { ...DEFAULT_VIEW, status: 'deactivated' };
  if (query.get('emailVerified') === 'false') return { ...DEFAULT_VIEW, emailVerified: 'false' };
  return remembered ?? DEFAULT_VIEW;
}

export function usersParams(view: UsersView): AdminUsersParams {
  return {
    ...(view.q === undefined ? {} : { q: view.q }),
    ...(view.status === '' ? {} : { status: view.status }),
    ...(view.emailVerified === '' ? {} : { emailVerified: view.emailVerified }),
    ...(view.twoFactor === '' ? {} : { twoFactor: view.twoFactor }),
    sort: view.sort,
    ...(view.page === 1 ? {} : { offset: String((view.page - 1) * PAGE_SIZE) }),
  };
}

export const isFiltered = (view: UsersView) =>
  view.q !== undefined || view.status !== '' || view.emailVerified !== '' || view.twoFactor !== '';
