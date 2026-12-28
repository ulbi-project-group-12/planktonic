'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import { AlertCircle, CalendarClock } from 'lucide-react';
import { MESSAGE_BODY_MAX_LENGTH, type ScheduledMessageResponse } from '@app/contracts';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useApiErrorText, useAuthMe } from '@/shared/api';
import { cn } from '@/shared/lib';
import {
  Button,
  Markdown,
  type MentionDirectory,
  MentionsProvider,
  Modal,
  Textarea,
  Typography,
} from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  browserTimeZone,
  useChannelScheduledMessages,
  useDeleteScheduledMessage,
  useIsLeftOver,
  useNotePublishedKeys,
  useSendScheduledMessageNow,
  useUpdateScheduledMessage,
} from '../model/scheduled-messages';
import { useIsKeyPublished } from '../model/composer-drafts';
import {
  decodeMentions,
  encodeMentions,
  keepPresentPicks,
  type MentionPick,
} from '../model/mention-input';
import { ScheduleTimeDialog } from './schedule-time-dialog';

/**
 * "Scheduled" of one channel (UL-201): the author's messages waiting for their time, each with
 * edit, move, send now and delete. Hidden while there are none. A failed one says why, in the
 * author's language, and stays until it is moved or deleted. A body shows its mentions as the feed
 * does (`@Name`, not `<@userId>`), and edits as the composer writes them.
 */
export function ScheduledMessagesPanel({
  workspaceSlug,
  channelId,
}: {
  workspaceSlug: string;
  channelId: string;
}) {
  const t = useTranslations('chat.schedule');
  const list = useChannelScheduledMessages(channelId);
  // Here and not in the row: the message may leave the loaded feed before the list is opened.
  useNotePublishedKeys(channelId);
  const members = useWorkspaceMembers(workspaceSlug);
  const me = useAuthMe();
  const currentUserId = me.data?.id;
  const directory = useMemo<MentionDirectory>(() => {
    const names = new Map(
      (members.data ?? []).map((member) => [member.userId.toLowerCase(), member.name]),
    );
    return { currentUserId, nameOf: (userId) => names.get(userId.toLowerCase()) };
  }, [members.data, currentUserId]);
  const [open, setOpen] = useState(false);
  const items = list.data?.scheduledMessages ?? [];
  if (items.length === 0) return null;
  const failed = items.filter((item) => item.status === 'failed').length;

  return (
    <>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="s"
          variant="subtle"
          onClick={() => {
            setOpen(true);
          }}
        >
          {failed > 0 ? <AlertCircle className="text-danger" /> : <CalendarClock />}
          {t('listButton', { count: items.length })}
        </Button>
        {failed > 0 ? (
          <Typography size="caption" className="text-danger">
            {t('failedCount', { count: failed })}
          </Typography>
        ) : null}
      </div>
      <Modal
        isShown={open}
        size="m"
        title={t('listTitle')}
        onClose={() => {
          setOpen(false);
        }}
      >
        <MentionsProvider value={directory}>
          <ul className="flex flex-col divide-y divide-line">
            {items.map((item) => (
              <ScheduledMessageItem
                key={item.id}
                channelId={channelId}
                item={item}
                nameOf={directory.nameOf}
              />
            ))}
          </ul>
        </MentionsProvider>
      </Modal>
    </>
  );
}

function ScheduledMessageItem({
  channelId,
  item,
  nameOf,
}: {
  channelId: string;
  item: ScheduledMessageResponse;
  nameOf: MentionDirectory['nameOf'];
}) {
  const t = useTranslations('chat.schedule');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const update = useUpdateScheduledMessage(channelId);
  const sendNow = useSendScheduledMessageNow(channelId);
  const remove = useDeleteScheduledMessage(channelId);
  const [editing, setEditing] = useState<string | null>(null);
  // The mentions of the text being edited, so `@Name` goes back as `<@userId>` on save.
  const [picks, setPicks] = useState<MentionPick[]>([]);
  const [moving, setMoving] = useState(false);
  const tComposer = useTranslations('chat.composer');
  // What Save sends: the decoded `@Name` turns back into the longer `<@userId>`, so the limit is
  // checked on that, not on the text in the box.
  const encoded = editing === null ? '' : encodeMentions(editing, picks);
  const overLimit = encoded.length > MESSAGE_BODY_MAX_LENGTH;
  // Its key is a message of the channel already (UL-1039): it will not go out again, whatever is
  // written in it now, so only Delete is left.
  const isOut = useIsKeyPublished(channelId, item.clientMsgId);
  const isLeftOver = useIsLeftOver(channelId, isOut);
  const busy =
    item.status === 'sending' || update.isPending || sendNow.isPending || remove.isPending;

  const report = (error: unknown) => {
    toast({ palette: 'danger', title: t('actionFailed'), description: errorText(error) });
  };
  const id = { scheduledMessageId: item.id };

  return (
    <li className="flex flex-col gap-2 py-3" aria-busy={busy || undefined}>
      <div className="flex flex-wrap items-center gap-2">
        {/* Both texts lie in one grid cell and the time keeps its room: nothing below moves, so
            Delete stays under the finger (UL-836). */}
        <span className="grid">
          <Typography
            size="caption"
            color="text-secondary"
            className={cn('col-start-1 row-start-1', isLeftOver && 'invisible')}
          >
            {t('sendAt', {
              time: format.dateTime(new Date(item.sendAt), 'dateTime', {
                timeZone: browserTimeZone(),
              }),
            })}
          </Typography>
          {isLeftOver ? (
            <Typography size="caption" color="text-secondary" className="col-start-1 row-start-1">
              {t('isOut')}
            </Typography>
          ) : null}
        </span>
        {item.status === 'sending' ? (
          <Typography size="caption" color="text-secondary">
            {t('sending')}
          </Typography>
        ) : null}
      </div>
      {item.status === 'failed' ? (
        <p role="alert" className="flex items-start gap-1.5 text-caption text-danger">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {errorText({ code: item.failureCode ?? 'server.internal' })}
        </p>
      ) : null}
      {editing === null ? (
        <Markdown content={item.body} className="wrap-anywhere" softBreaks mentions />
      ) : (
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={t('editLabel')}
            value={editing}
            maxLength={MESSAGE_BODY_MAX_LENGTH}
            // Locked while saving: what is typed now would not be in the request it waits for.
            disabled={update.isPending}
            aria-invalid={overLimit || undefined}
            onChange={(event) => {
              setEditing(event.target.value);
              setPicks(keepPresentPicks(event.target.value, picks));
            }}
          />
          <div className="flex gap-2">
            <Button
              type="button"
              size="s"
              disabled={busy || isOut || overLimit || editing.trim() === ''}
              onClick={() => {
                update.mutate(
                  { ...id, data: { body: encoded } },
                  {
                    onSuccess: () => {
                      setEditing(null);
                    },
                    onError: report,
                  },
                );
              }}
            >
              {t('save')}
            </Button>
            <Button
              type="button"
              size="s"
              variant="subtle"
              disabled={update.isPending}
              onClick={() => {
                setEditing(null);
              }}
            >
              {t('cancel')}
            </Button>
          </div>
          {overLimit ? (
            <p className="text-caption text-danger">
              {tComposer('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })}
            </p>
          ) : null}
        </div>
      )}
      {editing === null ? (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="s"
            variant="secondary"
            disabled={busy || isOut}
            onClick={() => {
              sendNow.mutate(id, { onError: report });
            }}
          >
            {t('sendNow')}
          </Button>
          <Button
            type="button"
            size="s"
            variant="subtle"
            disabled={busy || isOut}
            onClick={() => {
              setMoving(true);
            }}
          >
            {t('move')}
          </Button>
          <Button
            type="button"
            size="s"
            variant="subtle"
            disabled={busy || isOut}
            onClick={() => {
              const decoded = decodeMentions(item.body, nameOf);
              setPicks(decoded.picks);
              setEditing(decoded.text);
            }}
          >
            {t('edit')}
          </Button>
          <Button
            type="button"
            size="s"
            variant="subtle"
            palette="danger"
            disabled={busy}
            onClick={() => {
              remove.mutate(id, { onError: report });
            }}
          >
            {t('delete')}
          </Button>
        </div>
      ) : null}
      <ScheduleTimeDialog
        isShown={moving}
        title={t('moveTitle')}
        confirmLabel={t('move')}
        initial={new Date(item.sendAt)}
        pending={update.isPending}
        confirmDisabled={isOut}
        error={update.isError ? errorText(update.error) : undefined}
        onConfirm={(sendAt) => {
          update.mutate(
            { ...id, data: { sendAt: sendAt.toISOString() } },
            {
              onSuccess: () => {
                setMoving(false);
              },
            },
          );
        }}
        onClose={() => {
          update.reset();
          setMoving(false);
        }}
      />
    </li>
  );
}
