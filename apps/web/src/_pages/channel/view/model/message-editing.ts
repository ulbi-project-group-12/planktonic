import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { MessageResponse } from '@app/contracts';
import {
  getApiErrorCode,
  getSessionStamp,
  type MessagesUpdateMutationVariables,
} from '@/shared/api';
import { useEditNotices } from './edit-notices';
import {
  bodyOf,
  getMessageEdit,
  isEditShown,
  type MessageEdit,
  nextEditSession,
  setMessageEdit,
  useIsLeftEdit,
  useMessageEdit,
  useShowsEditOf,
} from './kept-texts';
import { decodeMentions, keepPresentPicks } from './mention-input';
import { fetchLatestMessage, messagesQueryKey, useEditMessage } from './messages';

type SessionTarget = Pick<MessageEdit, 'session' | 'channelId' | 'messageId' | 'seq'>;

/** The edit `target` was taken from, if it is still open. */
function openEditOf({ channelId, session }: SessionTarget): MessageEdit | null {
  const edit = getMessageEdit(channelId);
  return edit?.session === session ? edit : null;
}

function patchEdit(target: SessionTarget, change: Partial<MessageEdit>): void {
  const edit = openEditOf(target);
  if (edit) setMessageEdit(target.channelId, { ...edit, ...change });
}

/**
 * The inline-edit session of one channel feed. It is kept beside the drafts (`kept-texts.ts`), so
 * the text and the outcome of a save survive the editor unmounting: the row scrolling out of the
 * virtual list, the message leaving the cached pages, the feed passing through its error state, or
 * the person going to another channel. A save that fails while they are away is told by a toast.
 *
 * `nameOf` turns the mentions of the stored body into names for the editor; one it does not know
 * stays as the stored token.
 */
export function useMessageEditing(
  channelId: string,
  nameOf: (userId: string) => string | undefined,
) {
  // Read when an answer arrives, so a late one uses the names known by then.
  const nameOfRef = useRef(nameOf);
  useEffect(() => {
    nameOfRef.current = nameOf;
  });
  const queryClient = useQueryClient();
  const { tellNotSaved, tellClosed } = useEditNotices();
  const draft = useMessageEdit(channelId);
  const isLeft = useIsLeftEdit(channelId, draft !== null);
  useShowsEditOf(channelId);
  // Which edit each in-flight save belongs to, keyed by that request's own variables: several
  // saves can be pending at once (another channel, another message), and each answer is applied
  // to the edit that sent it, never to whichever is open when it arrives.
  const savingRef = useRef(new WeakMap<MessagesUpdateMutationVariables, SessionTarget>());
  // The newest read of the stored version per edit session: a read for one session (a late
  // conflict in another channel) never makes another session's read look stale.
  const latestRequestRef = useRef(new Map<number, number>());

  /** The message is gone: there is nothing left to save. A text of the person's own is offered. */
  const closeGone = useCallback(
    (target: SessionTarget) => {
      const edit = openEditOf(target);
      if (!edit) return;
      setMessageEdit(target.channelId, null);
      if (edit.text !== edit.initialText) tellClosed(edit.text);
    },
    [tellClosed],
  );

  /** The feed shows that the edited message was deleted elsewhere. */
  const closeDeleted = useCallback(() => {
    const edit = getMessageEdit(channelId);
    if (edit) closeGone(edit);
  }, [channelId, closeGone]);

  const loadLatest = useCallback(
    async (target: SessionTarget): Promise<void> => {
      const requests = latestRequestRef.current;
      const request = (requests.get(target.session) ?? 0) + 1;
      requests.set(target.session, request);
      const isNewestRequest = () => requests.get(target.session) === request;
      const stamp = getSessionStamp();
      patchEdit(target, { latestStatus: 'loading' });
      let message: MessageResponse | null;
      try {
        message = await fetchLatestMessage(target.channelId, target.messageId, target.seq);
      } catch {
        if (isNewestRequest()) patchEdit(target, { latestStatus: 'error' });
        return;
      }
      if (stamp !== getSessionStamp()) return;
      // `null`: the message is deleted (or gone), which no later answer can undo. The feed is read
      // again so the row shows the tombstone.
      if (message === null) {
        closeGone(target);
        void queryClient.invalidateQueries({ queryKey: messagesQueryKey(target.channelId) });
        return;
      }
      const edit = openEditOf(target);
      if (!edit) return;
      // An earlier save whose answer was lost, or the same words from another tab: it is saved.
      if (message.version > edit.version && message.body === bodyOf(edit)) {
        setMessageEdit(target.channelId, null);
        void queryClient.invalidateQueries({ queryKey: messagesQueryKey(target.channelId) });
        return;
      }
      if (isNewestRequest()) patchEdit(target, { latestStatus: 'idle' });
      // Answers can arrive out of order: an older version never replaces a newer one.
      if (edit.latest && edit.latest.version >= message.version) return;
      patchEdit(target, {
        latest: {
          body: decodeMentions(message.body, nameOfRef.current).text,
          version: message.version,
        },
      });
    },
    [closeGone, queryClient],
  );

  const { mutate } = useEditMessage({
    onSaved: (_, variables) => {
      const saved = savingRef.current.get(variables);
      if (saved && openEditOf(saved)) setMessageEdit(saved.channelId, null);
    },
    onError: (error, variables) => {
      const failed = savingRef.current.get(variables);
      if (!failed) return;
      const code = getApiErrorCode(error)?.code;
      // `useEditMessage` has already invalidated the feed; only the edit is left to close.
      if (code === 'message.not_found') {
        closeGone(failed);
        return;
      }
      const isConflict = code === 'message.version_conflict';
      patchEdit(failed, { saving: false, error });
      const tell = () => {
        if (openEditOf(failed) && !isEditShown(failed.channelId)) tellNotSaved(error, isConflict);
      };
      // After the read: it may show that the text is saved, or that the message is gone.
      if (isConflict) void loadLatest(failed).then(tell);
      else tell();
    },
  });

  const start = (message: Pick<MessageResponse, 'id' | 'seq' | 'body' | 'version'>) => {
    // An open draft is never replaced silently: the feed disables Edit on other rows meanwhile.
    if (getMessageEdit(channelId)) return;
    const decoded = decodeMentions(message.body, nameOf);
    setMessageEdit(channelId, {
      session: nextEditSession(),
      channelId,
      messageId: message.id,
      seq: message.seq,
      ...decoded,
      initialText: decoded.text,
      version: message.version,
      latest: null,
      latestStatus: 'idle',
      saving: false,
      error: null,
    });
  };

  const close = () => {
    setMessageEdit(channelId, null);
  };

  const setText = (text: string) => {
    const edit = getMessageEdit(channelId);
    if (!edit) return;
    // A mention that was deleted is forgotten: the same name typed again by hand is text.
    const picks = keepPresentPicks(text, edit.picks);
    setMessageEdit(channelId, { ...edit, text, picks, error: null });
  };

  const saveAt = (versionOf: (edit: MessageEdit) => number | undefined) => {
    // As of now: a second click in one frame must see what the first one started.
    const edit = getMessageEdit(channelId);
    const version = edit ? versionOf(edit) : undefined;
    if (!edit || version === undefined || edit.saving) return;
    setMessageEdit(channelId, { ...edit, version, saving: true, error: null });
    const variables: MessagesUpdateMutationVariables = {
      channelId,
      messageId: edit.messageId,
      data: { body: bodyOf(edit), version },
    };
    savingRef.current.set(variables, edit);
    mutate(variables);
  };

  const save = () => {
    saveAt((edit) => edit.version);
  };

  /** The user chose to save over the newer stored version: only now does the base move. */
  const saveOverLatest = () => {
    saveAt((edit) => edit.latest?.version);
  };

  const retryLatest = () => {
    if (draft) void loadLatest(draft);
  };

  return {
    draft,
    /** The length the server checks: a mention is longer stored than shown. */
    bodyLength: draft ? bodyOf(draft).length : 0,
    isSaving: draft?.saving ?? false,
    saveError: draft?.error ?? null,
    /** The edit was left here on an earlier visit: it is shown under the feed, not in its row. */
    isLeft,
    start,
    close,
    closeDeleted,
    setText,
    save,
    saveOverLatest,
    retryLatest,
  };
}

export type MessageEditing = ReturnType<typeof useMessageEditing>;
