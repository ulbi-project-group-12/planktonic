'use client';

import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { type ChannelType, MESSAGE_BODY_MAX_LENGTH, type MessageResponse } from '@app/contracts';
import { getSessionStamp, isApiError, useApiErrorText, useMessagesForward } from '@/shared/api';
import { routes } from '@/shared/config';
import { uuidv7 } from '@/shared/lib';
import { Alert, Button, Field, Modal, Select, Textarea } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useForwardTargets } from '../model/forward-targets';

interface ForwardMessageDialogProps {
  workspaceSlug: string;
  /** The channel the message is in, and its type (a closed channel never forwards to a public one). */
  source: { channelId: string; type: ChannelType; projectKey: string | null };
  message: Pick<MessageResponse, 'id' | 'body' | 'forwarded'>;
  isShown: boolean;
  onClose: () => void;
}

/**
 * «Forward» (UL-200): one target and an optional note. The copy carries a snapshot of the text and
 * a link to the original; the reader stays where they are and gets a toast with a link to the copy.
 * One `clientMsgId` per opening, so a double submit or a retry after a lost answer is one copy.
 */
export function ForwardMessageDialog({
  workspaceSlug,
  source,
  message,
  isShown,
  onClose,
}: ForwardMessageDialogProps) {
  const t = useTranslations('chat.forward');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const router = useRouter();
  const forward = useMessagesForward();
  const { targets, isPending } = useForwardTargets(workspaceSlug, source, {
    groupFallback: t('groupFallback'),
  });
  const [targetId, setTargetId] = useState<string>();
  const [note, setNote] = useState('');
  const [clientMsgId, setClientMsgId] = useState(() => uuidv7());
  const [error, setError] = useState<string>();

  const available = targets.filter((target) => target.unavailable === undefined);
  const hidesPublic = targets.some((target) => target.unavailable === 'closedToPublic');
  const tooLong = note.length > MESSAGE_BODY_MAX_LENGTH;
  // The copy shows the original's text, never the note of a copy that was forwarded on.
  const preview = message.forwarded?.body ?? message.body;

  const close = () => {
    setTargetId(undefined);
    setNote('');
    setError(undefined);
    setClientMsgId(uuidv7());
    onClose();
  };

  const submit = async (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!targetId || tooLong || forward.isPending) return;
    setError(undefined);
    const session = getSessionStamp();
    try {
      const copy = await forward.mutateAsync({
        channelId: source.channelId,
        messageId: message.id,
        data: { targetChannelId: targetId, clientMsgId, note },
      });
      if (session !== getSessionStamp()) return;
      toast({
        title: t('done'),
        action: {
          label: t('openCopy'),
          onClick: () => {
            router.push(routes.channel(workspaceSlug, copy.channelId, { message: copy.id }));
          },
        },
      });
      close();
    } catch (failure) {
      setError(isApiError(failure) ? errorText(failure) : tCommon('errors.network'));
    }
  };

  return (
    <Modal isShown={isShown} onClose={close} title={t('title')} size="m">
      {error ? (
        <Alert palette="danger" title={t('failed')} description={error} className="mb-4" />
      ) : null}
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-5">
        <blockquote className="line-clamp-4 border-l-2 border-line pl-3 text-body-s text-fg-secondary wrap-anywhere">
          {preview}
        </blockquote>
        <Field label={t('target')} hint={hidesPublic ? t('closedToPublicHint') : undefined}>
          <Select
            id="forward-message-target"
            aria-label={t('target')}
            searchable
            options={available.map((target) => ({ value: target.channelId, label: target.label }))}
            value={targetId ? [targetId] : []}
            onValueChange={(value) => {
              setTargetId(value[0]);
              setError(undefined);
              // A new target is a new copy: a key spent on the previous target (a lost answer)
              // would be refused there with 409.
              if (value[0] !== targetId) setClientMsgId(uuidv7());
            }}
            placeholder={isPending ? t('loadingTargets') : t('targetPlaceholder')}
            disabled={isPending && available.length === 0}
          />
        </Field>
        <Field
          label={t('note')}
          error={tooLong ? t('noteTooLong', { max: MESSAGE_BODY_MAX_LENGTH }) : undefined}
        >
          <Textarea
            placeholder={t('notePlaceholder')}
            rows={3}
            value={note}
            onChange={(event) => {
              setNote(event.target.value);
            }}
          />
        </Field>
        <div className="flex justify-end gap-3 pt-1">
          <Button type="button" variant="secondary" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          <Button type="submit" loading={forward.isPending} disabled={!targetId || tooLong}>
            {t('submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
