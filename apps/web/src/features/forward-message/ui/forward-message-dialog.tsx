'use client';

import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { type ChannelType, MESSAGE_BODY_MAX_LENGTH, type MessageResponse } from '@app/contracts';
import {
  getApiErrorCode,
  getSessionStamp,
  isApiError,
  useApiErrorText,
  useMessagesForward,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { cn, uuidv7 } from '@/shared/lib';
import {
  Alert,
  Button,
  Field,
  Modal,
  Select,
  Textarea,
  useIsConcealed,
  WaitingNote,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { doubtAfter, outcomeOf, pairOf } from '../model/forward-attempts';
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
 *
 * One `clientMsgId` for each target and note while the dialog is open (UL-1036), so going back to
 * a pair whose answer was lost sends its own key again and gets the stored copy. The keys go with
 * the dialog; the warning of a lost answer says so.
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
  const tComposer = useTranslations('chat.composer');
  const errorText = useApiErrorText();
  const router = useRouter();
  // `always`: offline, the default would queue the request and send it later, also after the
  // dialog is closed.
  const forward = useMessagesForward({ mutation: { networkMode: 'always' } });
  const { targets, isPending } = useForwardTargets(workspaceSlug, source, {
    groupFallback: t('groupFallback'),
  });
  const [targetId, setTargetId] = useState<string>();
  const [note, setNote] = useState('');
  const keysRef = useRef(new Map<string, string>());
  // The pairs that got no clear answer: their copy may exist.
  const [doubtful, setDoubtful] = useState<ReadonlySet<string>>(() => new Set());
  const isConcealed = useIsConcealed();
  const [error, setError] = useState<string>();
  // Goes up when the dialog is closed or removed: an answer to an earlier visit has no dialog.
  const visitRef = useRef(0);
  useEffect(
    () => () => {
      visitRef.current += 1;
    },
    [],
  );

  const available = targets.filter((target) => target.unavailable === undefined);
  // The lists may leave while the dialog is open (UL-1115). The choice is kept, but nothing is sent
  // to a channel whose name is not on screen.
  const isTargetKnown = available.some(({ channelId }) => channelId === targetId);
  const hidesPublic = targets.some((target) => target.unavailable === 'closedToPublic');
  const tooLong = note.length > MESSAGE_BODY_MAX_LENGTH;
  // The copy shows the original's text, never the note of a copy that was forwarded on.
  const preview = message.forwarded?.body ?? message.body;
  const pair = targetId ? pairOf(targetId, note) : undefined;
  const isUnclear = pair !== undefined && doubtful.has(pair);
  // Another pair got no answer: its copy may exist whatever is sent now.
  const isOtherUnclear = pair !== undefined && !isUnclear && doubtful.size > 0;

  const close = () => {
    visitRef.current += 1;
    setTargetId(undefined);
    setNote('');
    setError(undefined);
    keysRef.current.clear();
    setDoubtful(new Set());
    onClose();
  };

  const submit = async (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!targetId || !isTargetKnown || tooLong || forward.isPending || isConcealed) return;
    setError(undefined);
    // Nothing leaves the browser, so nothing new is in doubt.
    if (!navigator.onLine) {
      setError(tCommon('errors.network'));
      return;
    }
    const sent = pairOf(targetId, note);
    const clientMsgId = keysRef.current.get(sent) ?? uuidv7();
    keysRef.current.set(sent, clientMsgId);
    const openVisit = visitRef.current;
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
      // A dialog closed meanwhile may have been followed by another one, which must stay.
      if (openVisit === visitRef.current) close();
    } catch (failure) {
      if (session !== getSessionStamp()) return;
      const outcome = outcomeOf(failure);
      const inDoubt = outcome === 'lost' || (outcome === 'refused' && doubtful.has(sent));
      const text = isApiError(failure) ? errorText(failure) : tCommon('errors.network');
      if (openVisit !== visitRef.current) {
        toast(
          inDoubt
            ? { palette: 'warning', title: t('unclearTitle'), description: t('unclearClosed') }
            : { palette: 'danger', title: t('failed'), description: text },
        );
        return;
      }
      if (getApiErrorCode(failure)?.code === 'message.client_msg_id_reused') {
        keysRef.current.delete(sent);
      }
      setDoubtful((current) => doubtAfter(current, sent, outcome));
      // The warning tells a lost answer; a refusal has a reason of its own.
      if (outcome !== 'lost') setError(text);
    }
  };

  return (
    <Modal isShown={isShown} onClose={close} title={t('title')} size="m">
      {error ? (
        <Alert palette="danger" title={t('failed')} description={error} className="mb-4" />
      ) : null}
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-5">
        <blockquote
          className={cn(
            'line-clamp-4 border-l-2 border-line pl-3 text-body-s text-fg-secondary wrap-anywhere',
            // The note stays, the quote of an unconfirmed feed does not (UL-1120).
            isConcealed && 'invisible',
          )}
        >
          {preview}
        </blockquote>
        <Field label={t('target')} hint={hidesPublic ? t('closedToPublicHint') : undefined}>
          <Select
            id="forward-message-target"
            aria-label={t('target')}
            searchable
            options={available.map((target) => ({ value: target.channelId, label: target.label }))}
            value={targetId && isTargetKnown ? [targetId] : []}
            onValueChange={(value) => {
              // A list opened before the request can still be picked from.
              if (forward.isPending) return;
              setTargetId(value[0]);
              setError(undefined);
            }}
            placeholder={isPending ? t('loadingTargets') : t('targetPlaceholder')}
            // Locked like the note: what the request carries is what stays on screen.
            disabled={forward.isPending || (isPending && available.length === 0)}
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
            // A successful answer closes the dialog: text typed meanwhile would be lost.
            readOnly={forward.isPending}
            className="read-only:bg-sunken read-only:text-fg-muted"
            onChange={(event) => {
              setNote(event.target.value);
            }}
          />
        </Field>
        {/* One place for both warnings, as tall as the taller one: a note being edited switches
            them, and the field and the buttons stay where they are. */}
        {doubtful.size > 0 ? (
          <div role="alert" className="grid grid-cols-1">
            <Alert
              palette="warning"
              role={null}
              title={t('unclearTitle')}
              description={t('unclear')}
              className={cn('col-start-1 row-start-1', !isUnclear && 'invisible')}
            />
            <Alert
              palette="warning"
              role={null}
              title={t('unclearOther')}
              className={cn('col-start-1 row-start-1', !isOtherUnclear && 'invisible')}
            />
          </div>
        ) : null}
        <WaitingNote isShown={isConcealed}>{tComposer('sendWaitsForPage')}</WaitingNote>
        <div className="flex justify-end gap-3 pt-1">
          <Button type="button" variant="secondary" onClick={close}>
            {tCommon('actions.cancel')}
          </Button>
          <Button
            type="submit"
            loading={forward.isPending}
            disabled={!isTargetKnown || tooLong || isConcealed}
          >
            {t('submit')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
