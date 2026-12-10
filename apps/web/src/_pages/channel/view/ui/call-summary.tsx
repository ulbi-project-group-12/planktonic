'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { NotebookPen } from 'lucide-react';
import { z } from 'zod';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { useIsInVoiceCall, type VoiceRoomStore } from '@/features/voice-room';
import { uuidv7 } from '@/shared/lib';
import { Button, Field, Modal, Textarea } from '@/shared/ui';
import { addPendingChannelSend } from '../model/composer-drafts';
import { useSendMessage } from '../model/messages';

/**
 * The message body of a call summary: a bold marker line, an empty line, the text. The marker is
 * stored in the text (no new fields), so it is written once in the sender's language.
 */
export function callSummaryBody(marker: string, text: string): string {
  return `**${marker}**\n\n${text.trim()}`;
}

interface CallSummaryProps {
  channelId: string;
  /** Archived channels take no messages. */
  disabled?: boolean;
  /** Called after a summary is handed to the send queue, so the feed follows it. */
  onSend?: () => void;
  /** Tests pass their own voice store; the app uses the tab's one. */
  voiceStore?: VoiceRoomStore;
}

/**
 * "Write up agreements" in a running call (UL-448). The text goes to the call's channel as a
 * regular message through the composer's path: a fresh `clientMsgId`, an optimistic row, the
 * same mutation, so a retry from the failed row never duplicates it. "Create task from message"
 * then works on it like on any message.
 */
export function CallSummary({ channelId, disabled = false, onSend, voiceStore }: CallSummaryProps) {
  const t = useTranslations('channel.voice.summary');
  const tCommon = useTranslations('common.actions');
  const inCall = useIsInVoiceCall(channelId, voiceStore);
  const send = useSendMessage();
  const [open, setOpen] = useState(false);

  const marker = t('marker');
  // The marker counts toward the message limit.
  const max = MESSAGE_BODY_MAX_LENGTH - callSummaryBody(marker, '').length;
  const [schema] = useState(() =>
    z.object({
      text: z.string().trim().min(1, { message: 'required' }).max(max, { message: 'tooLong' }),
    }),
  );
  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<{ text: string }>({ resolver: zodResolver(schema), defaultValues: { text: '' } });

  const close = () => {
    setOpen(false);
    reset({ text: '' });
  };

  const onSubmit = handleSubmit(({ text }) => {
    const clientMsgId = uuidv7();
    const body = callSummaryBody(marker, text);
    // As in the composer: the optimistic row appears in the same commit that closes the form.
    addPendingChannelSend(channelId, {
      clientMsgId,
      body,
      createdAt: Date.now(),
      status: 'pending',
    });
    send.mutate({ channelId, data: { clientMsgId, body } });
    close();
    onSend?.();
  });

  const errorKey = errors.text?.message;
  const error =
    errorKey === 'required'
      ? t('required')
      : errorKey === 'tooLong'
        ? t('tooLong', { max })
        : undefined;

  return (
    <>
      {inCall ? (
        <Button
          type="button"
          variant="subtle"
          size="s"
          disabled={disabled}
          onClick={() => {
            setOpen(true);
          }}
        >
          <NotebookPen aria-hidden />
          {t('open')}
        </Button>
      ) : null}
      {/* Stays open if the call ends while the user writes: the text is still worth posting. */}
      <Modal isShown={open} onClose={close} title={t('title')} size="m">
        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
          <Field label={t('label')} hint={t('hint')} error={error}>
            <Textarea placeholder={t('placeholder')} rows={6} autoFocus {...register('text')} />
          </Field>
          <div className="flex justify-end gap-3 pt-1">
            <Button type="button" variant="secondary" onClick={close}>
              {tCommon('cancel')}
            </Button>
            <Button type="submit" disabled={disabled}>
              {t('submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
