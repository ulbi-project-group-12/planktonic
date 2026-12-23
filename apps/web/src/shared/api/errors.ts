import { ErrorParams } from '@app/contracts';
import { z } from 'zod';
import { ApiError } from './http-client';

/**
 * One server-side problem with a request: `path` names the field (`email`, `items.0.name`),
 * `code` (from the contracts' `ERROR_MESSAGES`) says what is wrong, `params` fill its text and
 * `message` is the api's English fallback.
 */
export interface ApiIssue {
  path: string;
  code?: string;
  params?: ErrorParams;
  message: string;
}

// Only the `issues` part of the contract: the validation 400 and field conflicts such as the 409
// on registration both carry it, so any status with a well-formed list is accepted. `code` is read
// as any string, so a code newer than this build still keeps its issue on the field.
const IssuesBody = z.object({
  issues: z.array(
    z.object({
      path: z.string(),
      code: z.string().optional(),
      params: ErrorParams.optional(),
      message: z.string(),
    }),
  ),
});

const CodedBody = z.object({
  code: z.string(),
  params: ErrorParams.optional(),
  message: z.string().optional(),
});

/**
 * Narrows a hook or mutation error to an HTTP error answered by the api. Network failures and
 * aborted requests are not `ApiError`.
 */
export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

/**
 * Whether the api answered with exactly this status: `hasApiStatus(error, 409)`. Returns a plain
 * boolean, so the `else` branch keeps whatever type the error already had.
 */
export function hasApiStatus(error: unknown, status: number): boolean {
  return isApiError(error) && error.status === status;
}

/**
 * Whether the api refused to show the data (401, 403, 404). What is on screen must then go, while
 * any other failure of a refresh (no connection, a 5xx, a 429) may keep it.
 */
export function isAccessRefusal(error: unknown): boolean {
  return [401, 403, 404].some((status) => hasApiStatus(error, status));
}

/**
 * The field issues the api sent with an error (`issues: [{ path, message }]`), for showing each
 * message next to its form field. Empty when the error is not an HTTP error or carries no issues:
 * show a general message then.
 */
export function getApiIssues(error: unknown): ApiIssue[] {
  if (!isApiError(error)) return [];
  const parsed = IssuesBody.safeParse(error.body);
  return parsed.success ? parsed.data.issues : [];
}

/**
 * The error code the api sent (`workspace.not_found`, `validation.failed`, ...) with its params
 * and English `message`,
 * for looking the text up in the `errors` dictionary. `undefined` for a network failure or a body
 * without a code.
 */
export function getApiErrorCode(
  error: unknown,
): { code: string; params?: ErrorParams; message?: string } | undefined {
  if (!isApiError(error)) return undefined;
  const parsed = CodedBody.safeParse(error.body);
  return parsed.success ? parsed.data : undefined;
}
