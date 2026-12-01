import { useMutation } from '@tanstack/react-query';
import { useLocale } from 'next-intl';
import { authRequestEmailLink, signInWithEmailLink } from '@/shared/api';

/**
 * POST /api/auth/email-link: the same 202 for every address. The letter is written in the
 * interface language (the api reads Accept-Language), which may differ from the browser's own
 * after the language switcher, so the request names it.
 */
export function useRequestEmailLink() {
  const locale = useLocale();
  return useMutation({
    mutationFn: ({ email, next }: { email: string; next?: string }) =>
      authRequestEmailLink(
        { email, ...(next ? { next } : {}) },
        { headers: { 'accept-language': locale } },
      ),
  });
}

/** POST /api/auth/email-link/verify, then the session store takes the token over. */
export function useEmailLinkSignIn() {
  return useMutation({ mutationFn: signInWithEmailLink });
}
