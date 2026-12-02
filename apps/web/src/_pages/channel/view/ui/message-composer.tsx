import { useTranslations } from 'next-intl';
import { useRef, useState, type SubmitEvent } from 'react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { getApiErrorCode, useApiErrorText } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { Button, Input } from '@/shared/ui';
import { useSendMessage } from '../model/messages';

interface MessageComposerProps {
  channelId: string;
  isArchived: boolean;
  /** Called after a message was accepted (the feed then follows to it). */
  onSent?: () => void;
}

/** The temporary one-line composer of UL-183; statuses, retry and Markdown arrive in UL-192/193. */
export function MessageComposer({ channelId, isArchived, onSent }: MessageComposerProps) {
  const t = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const [draft, setDraft] = useState('');
  // The idempotency key of the draft being sent (UL-126). A failed send keeps it, so pressing
  // Send again after a lost response returns the stored message instead of posting a duplicate;
  // it is dropped once the send succeeds or the text changes (then it is another message).
  const clientMsgIdRef = useRef<string | null>(null);
  const send = useSendMessage(channelId);
  const sendDisabled =
    isArchived || draft.trim() === '' || draft.length > MESSAGE_BODY_MAX_LENGTH || send.isPending;
  const inputDisabled = isArchived || send.isPending;

  // A coded api refusal (403 send_forbidden, 409, …) says why; anything else is a plain failure.
  const errorMessage = !send.isError
    ? undefined
    : getApiErrorCode(send.error)?.code
      ? errorText(send.error)
      : t('failed');

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sendDisabled) return;
    clientMsgIdRef.current ??= uuidv7();
    send.mutate(
      { channelId, data: { clientMsgId: clientMsgIdRef.current, body: draft } },
      {
        onSuccess: () => {
          clientMsgIdRef.current = null;
          setDraft('');
          onSent?.();
        },
      },
    );
  };

  return (
    <form aria-label={t('form')} className="flex items-end gap-2" onSubmit={onSubmit}>
      <Input
        label={t('label')}
        value={draft}
        maxLength={MESSAGE_BODY_MAX_LENGTH}
        autoComplete="off"
        placeholder={isArchived ? t('archived') : t('placeholder')}
        disabled={inputDisabled}
        status={send.isError ? 'error' : 'default'}
        message={errorMessage}
        onChange={(event) => {
          if (event.target.value !== draft) clientMsgIdRef.current = null;
          setDraft(event.target.value);
          if (send.isError) send.reset();
        }}
      />
      <Button type="submit" disabled={sendDisabled} loading={send.isPending}>
        {t('send')}
      </Button>
    </form>
  );
}
