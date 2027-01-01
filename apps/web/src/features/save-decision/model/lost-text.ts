import { useCallback, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { getSessionStamp, sessionStore } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/lib';
import { dismissToast, toast } from '@/shared/ui/toast';
import { saveAttempts } from './save-attempts';

/** Long enough for somebody who was not looking at the screen: the text is nowhere else. */
const OFFER_MS = 10 * 60_000;

/**
 * The saves whose window was taken away, by `attemptId`, until one is opened again. Not a matter of
 * one window: the save under way may have been sent from an earlier one, which the person closed.
 */
const taken = new Set<string>();

interface Notice {
  palette: 'warning' | 'danger';
  title: string;
  description?: string;
}

/**
 * The window can go without the person closing it: the thread or the channel is refused, and its text
 * may not stay on screen. What they typed (`typed`) is then offered to copy. A save under way tells
 * of its outcome by itself: `isWindowTaken` says to offer the text there.
 *
 * Call `noteClosed` when the window closes as it should.
 */
export function useLostText(attemptId: string, isShown: boolean, typed: () => string) {
  const t = useTranslations('project.decisions.save.lost');
  const isClosedRef = useRef(!isShown);
  useEffect(() => {
    if (!isShown) return;
    isClosedRef.current = false;
    taken.delete(attemptId);
  }, [isShown, attemptId]);

  /** Without a text it only tells. The notice goes with the session, as the text would. */
  const offer = (text: string, notice: Notice, stamp = getSessionStamp()) => {
    if (text === '') {
      toast(notice);
      return;
    }
    const id = toast({
      ...notice,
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
            else offer(text, { palette: 'warning', title: t('copyFailed') }, stamp);
          });
        },
      },
    });
    const stop = sessionStore.subscribe(() => {
      if (stamp !== getSessionStamp()) dismissToast(id);
    });
  };

  const isWindowTaken = () => taken.has(attemptId);

  const leave = (stamp: string) => {
    if (isClosedRef.current) return;
    taken.add(attemptId);
    if (saveAttempts.get(attemptId)?.sending) return;
    const text = typed();
    // Not at once: React's strict mode takes the window away and puts it back.
    queueMicrotask(() => {
      if (!taken.has(attemptId) || text === '' || stamp !== getSessionStamp()) return;
      offer(text, { palette: 'warning', title: t('title') }, stamp);
    });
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

  const noteClosed = useCallback(() => {
    isClosedRef.current = true;
  }, []);
  return { offer, isWindowTaken, noteClosed };
}
