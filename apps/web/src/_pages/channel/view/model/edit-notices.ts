import { useCallback, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { getSessionStamp, sessionStore, useApiErrorText } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/lib';
import { dismissToast, toast, type ToastInput } from '@/shared/ui/toast';
import { onKeptTextsErased } from './kept-texts';
import { classifySendError } from './outgoing-messages';

/** The edit a toast is about. */
interface EditRef {
  channelId: string;
  session: number;
}

/** As long as any other toast. */
const CHANNEL_TOAST_MS = 15_000;

/**
 * A toast that holds a text of a channel, or says that one is kept there. It is about the edit with
 * the id `session` and goes when that edit would: once the user's session has ended or the channel's
 * texts are erased. Its action does nothing from then on.
 */
export function toastOfEdit({ channelId, session }: EditRef, input: ToastInput): void {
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
          // A sign-out under way has changed the stamp already and tells its listeners at its end.
          if (!isOver && stamp === getSessionStamp()) action.onClick();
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
  const stopErased = onKeptTextsErased((erased, lastSession) => {
    if (erased === channelId.toLowerCase() && session <= lastSession) withdraw();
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
    notSaved: (edit: EditRef, error: unknown, isConflict: boolean) => {
      const reason = isConflict ? t('versionConflict') : errorText(error, 'server.internal');
      toastOfEdit(edit, {
        palette: 'danger',
        // After a lost answer the edit may be saved all the same.
        title: classifySendError(error).outcomeUnknown ? t('unconfirmed') : t('notSaved'),
        description: `${reason} ${t('textKept')}`,
      });
    },
    closed: (edit: EditRef, text: string) => {
      toastOfEdit(edit, {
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
  const tellNotSaved = useCallback((edit: EditRef, error: unknown, isConflict: boolean) => {
    tellRef.current.notSaved(edit, error, isConflict);
  }, []);
  /** The message is gone and its edit with it: the last chance to take the text. */
  const tellClosed = useCallback((edit: EditRef, text: string) => {
    tellRef.current.closed(edit, text);
  }, []);
  return { tellNotSaved, tellClosed };
}
