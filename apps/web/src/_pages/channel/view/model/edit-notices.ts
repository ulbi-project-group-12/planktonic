import { useCallback, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { getSessionStamp, useApiErrorText } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/lib';
import { toast } from '@/shared/ui/toast';
import { classifySendError } from './outgoing-messages';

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
    notSaved: (error: unknown, isConflict: boolean) => {
      const reason = isConflict ? t('versionConflict') : errorText(error, 'server.internal');
      toast({
        palette: 'danger',
        // After a lost answer the edit may be saved all the same.
        title: classifySendError(error).outcomeUnknown ? t('unconfirmed') : t('notSaved'),
        description: `${reason} ${t('textKept')}`,
      });
    },
    closed: (text: string) => {
      const stamp = getSessionStamp();
      toast({
        palette: 'warning',
        title: t('closed'),
        action: {
          label: t('copyText'),
          onClick: () => {
            // The toast can outlive the session: the text is nobody else's.
            if (stamp === getSessionStamp()) void copy(text);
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
  const tellNotSaved = useCallback((error: unknown, isConflict: boolean) => {
    tellRef.current.notSaved(error, isConflict);
  }, []);
  /** The message is gone and its edit with it: the last chance to take the text. */
  const tellClosed = useCallback((text: string) => {
    tellRef.current.closed(text);
  }, []);
  return { tellNotSaved, tellClosed };
}
