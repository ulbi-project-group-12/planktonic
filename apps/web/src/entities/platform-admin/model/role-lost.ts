import { getApiErrorCode, hasApiStatus } from '@/shared/api';

/** The 404s that are about one record, not about the caller. */
const MISSING_RECORD = new Set(['admin.user_not_found', 'admin.workspace_not_found']);

/** A platform route that answered 404 for no record of its own: the role was taken away. */
export const isRoleLost = (error: unknown) =>
  hasApiStatus(error, 404) && !MISSING_RECORD.has(getApiErrorCode(error)?.code ?? '');
