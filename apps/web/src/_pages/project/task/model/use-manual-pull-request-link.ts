import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import { refreshTaskQuery, taskKeys } from '@/entities/task';
import {
  getSessionStamp,
  hasApiStatus,
  isApiError,
  useApiErrorText,
  useTaskPullRequestsLink,
  useTaskPullRequestsUnlink,
} from '@/shared/api';

/** Undefined when there is nothing to say: another change was on its way, or the session ended. */
type Outcome = { error?: string } | undefined;

/**
 * Linking a pull request to a task by its address and taking that back (UL-334), one change at a
 * time: a second press while one is sent does nothing. The answer holds no list, so the list is read
 * again, also after a failure that may have come from a change elsewhere or hides a success.
 */
export function useManualPullRequestLink(slug: string, key: string, taskKey: string) {
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const { mutateAsync: sendLink } = useTaskPullRequestsLink();
  const { mutateAsync: sendUnlink } = useTaskPullRequestsUnlink();
  // The state comes a render too late for the second of two quick presses.
  const isSendingRef = useRef(false);
  const [isSending, setIsSending] = useState(false);

  const send = async (request: () => Promise<unknown>): Promise<Outcome> => {
    if (isSendingRef.current) return undefined;
    isSendingRef.current = true;
    setIsSending(true);
    const session = getSessionStamp();
    let outcome: Outcome = {};
    let isListOld = true;
    try {
      await request();
    } catch (caught) {
      outcome = { error: isApiError(caught) ? errorText(caught) : tCommon('errors.network') };
      // The server refused before it looked at the links.
      isListOld = !hasApiStatus(caught, 400) && !hasApiStatus(caught, 429);
    } finally {
      isSendingRef.current = false;
      setIsSending(false);
    }
    if (session !== getSessionStamp()) return undefined;
    if (isListOld) {
      void refreshTaskQuery(queryClient, taskKeys.pullRequests(slug, key, taskKey));
    }
    return outcome;
  };

  return {
    isSending,
    link: (url: string) => send(() => sendLink({ slug, key, taskKey, data: { url } })),
    unlink: (number: number) =>
      send(() => sendUnlink({ slug, key, taskKey, number: String(number) })),
  };
}

export type ManualPullRequestLink = ReturnType<typeof useManualPullRequestLink>;
