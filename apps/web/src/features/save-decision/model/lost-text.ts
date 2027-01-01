import { useCallback, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { getSessionStamp, sessionStore } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/lib';
import { dismissToast, toast } from '@/shared/ui/toast';
import { saveAttempts } from './save-attempts';

/** Long enough for somebody who was not looking at the screen: the text is nowhere else. */
const OFFER_MS = 10 * 60_000;

/**
 * The window can go without the person closing it: the thread or the channel is refused, and its text
 * may not stay on screen. What they typed is then offered to copy (`typed`: the changed fields). A
 * save under way keeps its text and tells of its outcome by itself.
 *
 * Call the returned function when the window closes as it should.
 */
export function useOfferLostText(
  attemptId: string,
  isShown: boolean,
  typed: () => string[],
): () => void {
  const t = useTranslations('project.decisions.save.lost');
  const isClosedRef = useRef(false);
  useEffect(() => {
    if (isShown) isClosedRef.current = false;
  }, [isShown]);

  /** The notice goes with the session, as the text would. */
  const offer = (text: string, title: string, stamp: string) => {
    const id = toast({
      palette: 'warning',
      title,
      // One Escape too many, meant for the window that has just gone, must not take the text.
      keepOnEscape: true,
      duration: OFFER_MS,
      onRemoved: () => {
        stop();
      },
      action: {
        label: t('copy'),
        onClick: () => {
          if (stamp !== getSessionStamp()) return;
          void copyTextToClipboard(text).then((isCopied) => {
            if (stamp !== getSessionStamp()) return;
            if (isCopied) toast({ palette: 'success', title: t('copied') });
            // The button has closed its notice, and the text is nowhere else.
            else offer(text, t('copyFailed'), stamp);
          });
        },
      },
    });
    const stop = sessionStore.subscribe(() => {
      if (stamp !== getSessionStamp()) dismissToast(id);
    });
  };

  const leave = (stamp: string) => {
    if (isClosedRef.current || stamp !== getSessionStamp()) return;
    if (saveAttempts.get(attemptId)?.sending) return;
    const text = typed().join('\n\n');
    if (text !== '') offer(text, t('title'), stamp);
  };
  const leaveRef = useRef(leave);
  useEffect(() => {
    leaveRef.current = leave;
  });
  useEffect(() => {
    const stamp = getSessionStamp();
    return () => {
      leaveRef.current(stamp);
    };
  }, []);

  return useCallback(() => {
    isClosedRef.current = true;
  }, []);
}
