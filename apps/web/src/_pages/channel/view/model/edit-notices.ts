import { useCallback, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { getSessionStamp, sessionStore, useApiErrorText } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/lib';
import { dismissToast, toast, type ToastInput } from '@/shared/ui/toast';
import { onKeptTextsErased } from './kept-texts';
import { classifySendError } from './outgoing-messages';

/** As long as any other toast. */
const CHANNEL_TOAST_MS = 15_000;

/**
 * A toast that holds a text of a channel, or says that one is kept there. It goes, and its action does nothing any more, once the
 * session has ended or the channel's texts are erased: it must not give out what the page would not.
 */
export function toastOfChannel(channelId: string, input: ToastInput): void {
  const { action } = input;
  const stamp = getSessionStamp();
  let isOver = false;
  const id = toast({
    ...input,
    duration: CHANNEL_TOAST_MS,
    ...(action && {
      action: {
        ...action,
        onClick: () => {
          if (!isOver) action.onClick();
        },
      },
    }),
  });
  const end = () => {
    isOver = true;
    clearTimeout(timer);
    stopErased();
    stopSession();
  };
  const withdraw = () => {
    end();
    dismissToast(id);
  };
  const stopErased = onKeptTextsErased((erased) => {
    if (erased === channelId.toLowerCase()) withdraw();
  });
  const stopSession = sessionStore.subscribe(() => {
    if (stamp !== getSessionStamp()) withdraw();
  });
  // Gone by itself by then.
  const timer = setTimeout(end, CHANNEL_TOAST_MS);
}

/** Copies a text the person typed and says whether it worked. */
export function useCopyTypedText(): (text: string) => Promise<void> {
  const t = useTranslations('chat.editor');
  return async (text) => {
    const stamp = getSessionStamp();
    const copied = await copyTextToClipboard(text);
    if (stamp !== getSessionStamp()) return;
    toast(
      copied
        ? { palette: 'success', title: t('copied') }
        : { palette: 'danger', title: t('copyFailed') },
    );
  };
}

/**
 * Toasts about an edit for a person who has no editor to read it in (UL-1040). Both keep their
 * identity, and may be called after the screen that asked has gone.
 */
export function useEditNotices() {
  const t = useTranslations('chat.editor');
  const errorText = useApiErrorText();
  const copy = useCopyTypedText();
  const tell = {
    notSaved: (channelId: string, error: unknown, isConflict: boolean) => {
      const reason = isConflict ? t('versionConflict') : errorText(error, 'server.internal');
      toastOfChannel(channelId, {
        palette: 'danger',
        // After a lost answer the edit may be saved all the same.
        title: classifySendError(error).outcomeUnknown ? t('unconfirmed') : t('notSaved'),
        description: `${reason} ${t('textKept')}`,
      });
    },
    closed: (channelId: string, text: string) => {
      toastOfChannel(channelId, {
        palette: 'warning',
        title: t('closed'),
        action: {
          label: t('copyText'),
          onClick: () => {
            void copy(text);
          },
        },
      });
    },
  };
  const tellRef = useRef(tell);
  useEffect(() => {
    tellRef.current = tell;
  });
  /** A save failed: why, and that the text is still there. */
  const tellNotSaved = useCallback((channelId: string, error: unknown, isConflict: boolean) => {
    tellRef.current.notSaved(channelId, error, isConflict);
  }, []);
  /** The message is gone and its edit with it: the last chance to take the text. */
  const tellClosed = useCallback((channelId: string, text: string) => {
    tellRef.current.closed(channelId, text);
  }, []);
  return { tellNotSaved, tellClosed };
}
