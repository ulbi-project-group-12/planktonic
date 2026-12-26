import { getApiErrorCode, hasApiStatus } from '@/shared/api';

/**
 * Whether the platform gate refused the caller: the role was taken away. The gate answers like a
 * path no controller serves, so its 404 carries the code of the status. Every other 404 of an
 * admin route names what is missing (a user, a workspace, a setting), and says nothing about the
 * caller.
 */
export const isRoleLost = (error: unknown) =>
  hasApiStatus(error, 404) && getApiErrorCode(error)?.code === 'resource.not_found';
