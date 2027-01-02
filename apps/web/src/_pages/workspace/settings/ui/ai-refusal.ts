import { getApiErrorCode, hasApiStatus } from '@/shared/api';

/** The api says the person may not see or change the AI settings of the workspace. */
export function isRefusal(error: unknown): boolean {
  return (
    (hasApiStatus(error, 403) || hasApiStatus(error, 404)) && getApiErrorCode(error) !== undefined
  );
}
