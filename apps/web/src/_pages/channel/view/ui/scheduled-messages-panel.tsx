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
  readScheduled,
  useChannelScheduledMessages,
  useDeleteScheduledMessage,
  useInvalidateScheduled,
  useIsLeftOver,
  useNotePublishedKeys,
  useSendScheduledMessageNow,
  useUpdateScheduledMessage,
} from '../model/scheduled-messages';
import { useIsKeyPublished } from '../model/composer-drafts';
import { toastOfChannel, useCopyTypedText } from '../model/edit-notices';
import {
  bodyOf,
  getScheduledEdit,
  nextKeptId,
  scheduledSlot,
  type ScheduledEdits,
  setScheduledEdit,
  settleSave,
  startSave,
  useScheduledEdits,
} from '../model/kept-texts';
import { decodeMentions, keepPresentPicks } from '../model/mention-input';
import { ScheduleTimeDialog } from './schedule-time-dialog';

/** How much of a text changed elsewhere a toast quotes. */
const QUOTE_MAX_LENGTH = 200;

/**
 * Where the message of a row is: in the list; not in it any more (sent or deleted), so only its edit is
 * left; or nobody knows, while there is no list: it is loading or could not be loaded.
 */
type RowPlace = 'listed' | 'left' | 'unknown';

interface PanelRow {
  item: ScheduledMessageResponse;
  place: RowPlace;
}

/**
 * The list with the messages that have left it while their text was being edited, each in the place
 * it had: the server orders the list by time, then by id.
 */
function withKeptEdits(
  list: readonly ScheduledMessageResponse[] | undefined,
  edits: ScheduledEdits,
): PanelRow[] {
  const rows: PanelRow[] = (list ?? []).map((item) => ({ item, place: 'listed' }));
  const isBefore = (a: ScheduledMessageResponse, b: ScheduledMessageResponse) =>
    a.sendAt === b.sendAt ? a.id < b.id : Date.parse(a.sendAt) < Date.parse(b.sendAt);
  for (const { item } of Object.values(edits)) {
    if (list?.some(({ id }) => id === item.id)) continue;
    const next = rows.findIndex((row) => isBefore(item, row.item));
    rows.splice(next === -1 ? rows.length : next, 0, { item, place: list ? 'left' : 'unknown' });
  }
  return rows;
}

/**
 * "Scheduled" of one channel (UL-201): the author's messages waiting for their time, each with
 * edit, move, send now and delete. Hidden while there are none. A failed one says why, in the
 * author's language, and stays until it is moved or deleted. A body shows its mentions as the feed
 * does (`@Name`, not `<@userId>`), and edits as the composer writes them.
 *
 * A text being edited is kept beside the drafts (UL-1040): it survives closing the list and another
 * channel, and stays with a Copy button when its message has been sent or deleted meanwhile.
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
  const edits = useScheduledEdits(channelId);
  const rows = withKeptEdits(list.data?.scheduledMessages, edits);
  // Closed with its last row: it must not open by itself with the next scheduled message.
  if (open && rows.length === 0) setOpen(false);
  if (rows.length === 0) return null;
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
            if (list.isError) void list.refetch();
          }}
        >
          {failed > 0 ? <AlertCircle className="text-danger" /> : <CalendarClock />}
          {items.length > 0 ? t('listButton', { count: items.length }) : t('keptButton')}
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
            {rows.map(({ item, place }) => (
              <ScheduledMessageItem
                key={item.id}
                channelId={channelId}
                item={item}
                place={place}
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
  place,
  nameOf,
}: {
  channelId: string;
  item: ScheduledMessageResponse;
  place: RowPlace;
  nameOf: MentionDirectory['nameOf'];
}) {
  const t = useTranslations('chat.schedule');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const update = useUpdateScheduledMessage(channelId);
  const sendNow = useSendScheduledMessageNow(channelId);
  const remove = useDeleteScheduledMessage(channelId);
  const readListAgain = useInvalidateScheduled(channelId);
  const edit = useScheduledEdits(channelId)[item.id] ?? null;
  const copy = useCopyTypedText();
  const [moving, setMoving] = useState(false);
  const tComposer = useTranslations('chat.composer');
  // What Save sends: the decoded `@Name` turns back into the longer `<@userId>`, so the limit is
  // checked on that, not on the text in the box.
  const encoded = edit === null ? '' : bodyOf(edit);
  const overLimit = encoded.length > MESSAGE_BODY_MAX_LENGTH;
  // Its key is a message of the channel already (UL-1039): it will not go out again, whatever is
  // written in it now, so only Delete is left.
  const isOut = useIsKeyPublished(channelId, item.clientMsgId);
  const isListed = place === 'listed';
  const isLeftOver = useIsLeftOver(channelId, isOut && isListed);
  // Nothing written in it can go out any more: the text can only be taken along.
  const isOver = isOut || place === 'left';
  const isUnknown = place === 'unknown' && !isOut;
  const isSaving = edit !== null && edit.saving !== null;
  let note: string | null = null;
  if (edit !== null && isOut) note = t('sentKept');
  else if (edit !== null && place === 'left') note = t('goneKept');
  else if (isUnknown) note = t('unknownKept');
  else if (isLeftOver) note = t('isOut');
  const busy =
    (isListed && item.status === 'sending') ||
    update.isPending ||
    isSaving ||
    sendNow.isPending ||
    remove.isPending;

  const report = (error: unknown) => {
    toast({ palette: 'danger', title: t('actionFailed'), description: errorText(error) });
  };
  const id = { scheduledMessageId: item.id };

  const patch = (change: Partial<NonNullable<typeof edit>>) => {
    const current = getScheduledEdit(channelId, item.id);
    if (current) setScheduledEdit(channelId, item.id, { ...current, ...change });
  };
  const closeEdit = () => {
    setScheduledEdit(channelId, item.id, null);
  };
  /** Its outcome counts after the list or the channel has been left too, for the edit that sent it. */
  const save = async () => {
    const slot = scheduledSlot(channelId, item.id);
    const started = startSave(slot);
    if (!started) return;
    const { edit: sent, attempt } = started;
    const body = bodyOf(sent);
    const settle = (change?: Partial<typeof sent>) =>
      settleSave(slot, attempt, (current) => ({ ...current, ...change }));
    try {
      // The api takes the last text without a word about an earlier one: ask before replacing a text
      // that was written elsewhere. The list on screen may be older than that text, so it is read
      // anew; what is written between this read and the save is still replaced.
      const stored = await readScheduled(channelId, item.id);
      if (slot.get()?.saving !== attempt) return;
      if (!stored) {
        // Sent or deleted meanwhile: the row says so once the list has been read.
        await readListAgain();
        settle();
        return;
      }
      if (stored.body !== sent.base && stored.body !== body) {
        settle({ base: stored.body });
        void readListAgain();
        const { text } = decodeMentions(stored.body, nameOf);
        toastOfChannel(channelId, {
          palette: 'warning',
          title: t('changedElsewhere'),
          description: t('changedText', {
            text: text.length > QUOTE_MAX_LENGTH ? `${text.slice(0, QUOTE_MAX_LENGTH)}…` : text,
          }),
        });
        return;
      }
      await update.mutateAsync({ ...id, data: { body } });
      settleSave(slot, attempt, () => null);
    } catch (error) {
      // Nothing is told of an edit that has gone with the session or the access to its channel.
      if (settle()) report(error);
    }
  };

  return (
    <li className="flex flex-col gap-2 py-3" aria-busy={busy || undefined}>
      <div className="flex flex-wrap items-center gap-2">
        {/* Both texts lie in one grid cell and the time keeps its room: nothing below moves, so
            Delete stays under the finger (UL-836). */}
        <span className="grid">
          <Typography
            size="caption"
            color="text-secondary"
            className={cn('col-start-1 row-start-1', note !== null && 'invisible')}
          >
            {t('sendAt', {
              time: format.dateTime(new Date(item.sendAt), 'dateTime', {
                timeZone: browserTimeZone(),
              }),
            })}
          </Typography>
          {/* Always there: a live region that appears already filled is not reliably announced. */}
          <Typography
            as="span"
            role="status"
            size="caption"
            color="text-secondary"
            className="col-start-1 row-start-1"
          >
            {note}
          </Typography>
        </span>
        {isListed && item.status === 'sending' ? (
          <Typography size="caption" color="text-secondary">
            {t('sending')}
          </Typography>
        ) : null}
      </div>
      {isListed && item.status === 'failed' ? (
        <p role="alert" className="flex items-start gap-1.5 text-caption text-danger">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {errorText({ code: item.failureCode ?? 'server.internal' })}
        </p>
      ) : null}
      {edit === null ? (
        <Markdown content={item.body} className="wrap-anywhere" softBreaks mentions />
      ) : (
        <div className="flex flex-col gap-2">
          <Textarea
            aria-label={t('editLabel')}
            value={edit.text}
            maxLength={MESSAGE_BODY_MAX_LENGTH}
            // Locked while saving: what is typed now would not be in the request it waits for.
            disabled={isSaving}
            aria-invalid={overLimit || undefined}
            onChange={(event) => {
              const text = event.target.value;
              patch({ text, picks: keepPresentPicks(text, edit.picks) });
            }}
          />
          <div className="flex gap-2">
            <Button
              type="button"
              size="s"
              // One button that changes what it does: it keeps the focus, and both labels lie in one
              // place, so that nothing moves when the time comes (UL-836).
              disabled={
                isOver ? isSaving : busy || isUnknown || overLimit || edit.text.trim() === ''
              }
              onClick={() => {
                void (isOver ? copy(edit.text) : save());
              }}
            >
              <span className="grid">
                <span
                  aria-hidden={isOver}
                  className={cn('col-start-1 row-start-1', isOver && 'invisible')}
                >
                  {t('save')}
                </span>
                <span
                  aria-hidden={!isOver}
                  className={cn('col-start-1 row-start-1', !isOver && 'invisible')}
                >
                  {t('copy')}
                </span>
              </span>
            </Button>
            <Button type="button" size="s" variant="subtle" disabled={isSaving} onClick={closeEdit}>
              {isOver ? t('discard') : t('cancel')}
            </Button>
            {isUnknown ? (
              // The last one: nothing moves, and no other button comes under the finger, when the list
              // is there.
              <Button
                type="button"
                size="s"
                variant="subtle"
                onClick={() => {
                  void copy(edit.text);
                }}
              >
                {t('copy')}
              </Button>
            ) : null}
          </div>
          {overLimit && !isOver ? (
            <p className="text-caption text-danger">
              {tComposer('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })}
            </p>
          ) : null}
        </div>
      )}
      {edit === null ? (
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
              setScheduledEdit(channelId, item.id, {
                session: nextKeptId(),
                item,
                base: item.body,
                ...decoded,
                saving: null,
              });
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
