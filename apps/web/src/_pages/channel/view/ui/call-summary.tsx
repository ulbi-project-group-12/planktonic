'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { NotebookPen } from 'lucide-react';
import { z } from 'zod';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import {
  useIsInVoiceCall,
  useIsJoiningVoiceCall,
  type VoiceRoomStore,
} from '@/features/voice-room';
import { uuidv7 } from '@/shared/lib';
import { Button, Field, Modal, Textarea, Tooltip } from '@/shared/ui';
import { addPendingChannelSend } from '../model/composer-drafts';
import { setCallSummary, useCallSummary } from '../model/kept-texts';
import { useSendMessage } from '../model/messages';

/**
 * The message body of a call summary: a bold marker, then the text on the same line. The marker
 * is stored in the text (no new fields), so it is written once in the sender's language. Inline,
 * not on a line of its own, so "Create task from message", which takes the first line as the
 * title, gets "Call summary: <what was agreed>" instead of just "Call summary".
 */
export function callSummaryBody(marker: string, text: string): string {
  return `**${marker}:** ${text.trim()}`;
}

interface CallSummaryProps {
  channelId: string;
  /** Archived channels take no messages. */
  disabled?: boolean;
  /** The channel is not confirmed since a reconnect (UL-1120): the text stays and is not sent. */
  isWaiting?: boolean;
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
export function CallSummary({
  channelId,
  disabled = false,
  isWaiting = false,
  onSend,
  voiceStore,
}: CallSummaryProps) {
  const t = useTranslations('channel.voice.summary');
  const tCommon = useTranslations('common.actions');
  const tComposer = useTranslations('chat.composer');
  const inCall = useIsInVoiceCall(channelId, voiceStore);
  const joining = useIsJoiningVoiceCall(channelId, voiceStore);
  const send = useSendMessage();
  const [open, setOpen] = useState(false);
  // Beside the drafts: it survives the way to another channel and back (UL-1040).
  const kept = useCallSummary(channelId);

  const marker = t('marker');
  // The marker counts toward the message limit.
  const max = MESSAGE_BODY_MAX_LENGTH - callSummaryBody(marker, '').length;
  const schema = useMemo(
    () =>
      z.object({
        text: z.string().trim().min(1, { message: 'required' }).max(max, { message: 'tooLong' }),
      }),
    [max],
  );
  const {
    register,
    handleSubmit,
    reset,
    clearErrors,
    getValues,
    formState: { errors },
  } = useForm<{ text: string }>({ resolver: zodResolver(schema), defaultValues: { text: kept } });

  // The kept text was erased (the session ended, access was lost) or belongs to another channel.
  useEffect(() => {
    if (getValues('text') !== kept) reset({ text: kept });
  }, [getValues, kept, reset]);

  // A started write-up stays reachable after the call ends (Esc hides it, see below), on the next
  // visit and in an archived channel; a new one is offered only during this channel's call.
  const hasDraft = kept.trim() !== '';

  // Esc, an overlay click or a swipe only hide the form: a long write-up survives a stray click.
  // Cancel and a successful send start the next one empty.
  const hide = () => {
    setOpen(false);
  };
  const discard = () => {
    setOpen(false);
    setCallSummary(channelId, '');
    reset({ text: '' });
  };

  const onSubmit = handleSubmit(({ text }) => {
    // A second click during the close animation must not validate the already emptied form.
    if (!open || disabled || isWaiting) return;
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
    discard();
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
      {inCall || hasDraft ? (
        <Tooltip content={t('open')}>
          <Button
            type="button"
            variant="subtle"
            size="s"
            // The archive takes no summary, but a text already written can still be read and copied.
            disabled={disabled && !hasDraft}
            data-voice-row
            className="relative size-11 px-0 desktop-s:size-10"
            onClick={() => {
              clearErrors();
              setOpen(true);
            }}
          >
            <NotebookPen className="size-5" aria-hidden />
            <span className="sr-only">{t('open')}</span>
          </Button>
        </Tooltip>
      ) : joining ? (
        // A wide header is right-aligned: a button that came only with the connection would move
        // Leave, Mute and Share under the pointer, so its place is held from the start (UL-836).
        <span
          aria-hidden
          data-slot="call-summary-place"
          className="hidden size-10 desktop-s:block"
        />
      ) : null}
      {/* Stays open if the call ends while the user writes: the text is still worth posting. */}
      <Modal isShown={open} onClose={hide} title={t('title')} size="m">
        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5">
          <Field
            label={t('label')}
            hint={disabled ? t('archived') : isWaiting ? tComposer('sendWaitsForPage') : t('hint')}
            error={error}
          >
            <Textarea
              placeholder={t('placeholder')}
              rows={6}
              autoFocus
              {...register('text', {
                onChange: (event: { target: { value: string } }) => {
                  setCallSummary(channelId, event.target.value);
                },
              })}
            />
          </Field>
          <div className="flex justify-end gap-3 pt-1">
            <Button type="button" variant="secondary" onClick={discard}>
              {tCommon('cancel')}
            </Button>
            <Button type="submit" disabled={disabled || isWaiting}>
              {t('submit')}
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
