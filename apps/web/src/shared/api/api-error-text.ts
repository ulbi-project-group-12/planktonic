import type { ErrorParams } from '@app/contracts';
import { useTranslations } from 'next-intl';
import { useCallback } from 'react';
import { getApiErrorCode } from './errors';

/** Anything that names an api error: a whole error body or one of its `issues`. */
export interface ApiErrorSource {
  code?: string;
  params?: ErrorParams;
  /** The api's English text, shown only for a code this build has no translation for. */
  message?: string;
}

/**
 * Turns an api error code (UL-452) into text in the interface language. `source` is an
 * `ApiErrorSource` (an issue, a body) or a whole `ApiError`: `workspace.not_found` is looked up
 * as `errors.api.workspace.not_found`, `params` fill its `{placeholders}`. A code the catalogs do
 * not know yet falls back to the api's English `message`, then to `fallback`.
 *
 * ```tsx
 * const errorText = useApiErrorText();
 * setError(field, { message: errorText(issue) });
 * errorText(error, 'server.internal'); // a whole ApiError
 * ```
 */
export function useApiErrorText() {
  const t = useTranslations('errors.api');
  return useCallback(
    (source: unknown, fallback = 'server.internal'): string => {
      const named = isSource(source) ? source : getApiErrorCode(source);
      // Codes are dynamic, so the typed keys cannot check them: `has` guards the lookup instead.
      type Key = Parameters<typeof t>[0];
      for (const code of [named?.code, fallback]) {
        if (code && t.has(code as Key)) return t(code as Key, named?.params as never);
        if (code === named?.code && named?.message) return named.message;
      }
      return named?.message ?? fallback;
    },
    [t],
  );
}

function isSource(value: unknown): value is ApiErrorSource {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Error) &&
    ('code' in value || 'message' in value)
  );
}
