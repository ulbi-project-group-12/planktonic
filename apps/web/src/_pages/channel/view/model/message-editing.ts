import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { MessageResponse } from '@app/contracts';
import { getApiErrorCode, type MessagesUpdateMutationVariables } from '@/shared/api';
import {
  decodeMentions,
  encodeMentions,
  keepPresentPicks,
  type MentionPick,
} from './mention-input';
import { fetchLatestMessage, messagesQueryKey, useEditMessage } from './messages';

/** The stored text (its mentions as `@Name`) and version read after a version conflict. */
export interface LatestVersion {
  body: string;
  version: number;
}

/** One inline edit: what the user typed and the version that text is based on. */
export interface EditingDraft {
  /** Distinguishes edits of the same message: a late answer applies only to its own session. */
  session: number;
  /** The channel it was opened in: switching channels leaves it behind. */
  channelId: string;
  messageId: string;
  seq: string;
  /** What the editor shows: `@Name` for the mentions in `picks`, not the stored `<@userId>`. */
  text: string;
  picks: MentionPick[];
  version: number;
  /** The newest stored version seen since a conflict; never moves `version` by itself. */
  latest: LatestVersion | null;
  latestStatus: 'idle' | 'loading' | 'error';
}

/** The body a save sends: the draft with its mentions encoded again (`setText` keeps `picks` true). */
function bodyOf({ text, picks }: Pick<EditingDraft, 'text' | 'picks'>): string {
  return encodeMentions(text, picks);
}

type SessionTarget = Pick<EditingDraft, 'session' | 'channelId' | 'messageId' | 'seq'>;

/** Whether `draft` is the very session `target` was taken from (same channel, same session). */
function isSession(draft: EditingDraft | null, target: SessionTarget): draft is EditingDraft {
  return draft?.session === target.session && draft.channelId === target.channelId;
}

/**
 * The inline-edit session of one channel feed. It lives in the feed, not in the editor, so the
 * draft and the outcome of a save survive the editor unmounting: the row scrolling out of the
 * virtual list, the message leaving the cached pages, or the feed passing through its error state.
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
  const [storedDraft, setStoredDraft] = useState<EditingDraft | null>(null);
  const draft = storedDraft?.channelId === channelId ? storedDraft : null;
  const sessionRef = useRef(0);
  // Which session each in-flight save belongs to, keyed by that request's own variables: several
  // saves can be pending at once (another channel, another message), and each answer is applied
  // to the session that sent it, never to whichever draft is open when it arrives.
  const savingRef = useRef(new WeakMap<MessagesUpdateMutationVariables, SessionTarget>());
  // The newest read of the stored version per edit session: a read for one session (a late
  // conflict in another channel) never makes another session's read look stale.
  const latestRequestRef = useRef(new Map<number, number>());

  /**
   * The message of `target` was deleted elsewhere: there is nothing left to save, so its session
   * closes, and the feed is read again so the row shows the tombstone.
   */
  const closeDeleted = useCallback(
    (target: SessionTarget) => {
      setStoredDraft((current) => (isSession(current, target) ? null : current));
      void queryClient.invalidateQueries({ queryKey: messagesQueryKey(target.channelId) });
    },
    [queryClient],
  );

  const loadLatest = useCallback(
    (target: SessionTarget) => {
      const requests = latestRequestRef.current;
      const request = (requests.get(target.session) ?? 0) + 1;
      requests.set(target.session, request);
      const isNewestRequest = () => requests.get(target.session) === request;
      const update = (change: (current: EditingDraft) => EditingDraft) => {
        setStoredDraft((current) => (isSession(current, target) ? change(current) : current));
      };
      update((current) => ({ ...current, latestStatus: 'loading' }));
      fetchLatestMessage(target.channelId, target.messageId, target.seq).then(
        (message) => {
          // `null`: the message is deleted (or gone), which no later answer can undo.
          if (message === null) {
            closeDeleted(target);
            return;
          }
          update((current) => {
            const latestStatus = isNewestRequest() ? 'idle' : current.latestStatus;
            // Answers can arrive out of order: an older version never replaces a newer one.
            if (current.latest && current.latest.version >= message.version) {
              return { ...current, latestStatus };
            }
            return {
              ...current,
              latestStatus,
              latest: {
                body: decodeMentions(message.body, nameOfRef.current).text,
                version: message.version,
              },
            };
          });
        },
        () => {
          if (isNewestRequest()) update((current) => ({ ...current, latestStatus: 'error' }));
        },
      );
    },
    [closeDeleted],
  );

  const edit = useEditMessage({
    onSaved: (_, variables) => {
      const saved = savingRef.current.get(variables);
      if (saved) setStoredDraft((current) => (isSession(current, saved) ? null : current));
    },
    onError: (error, variables) => {
      const failed = savingRef.current.get(variables);
      const code = getApiErrorCode(error)?.code;
      if (failed && code === 'message.version_conflict') {
        loadLatest(failed);
      }
      // `useEditMessage` has already invalidated the feed; only the session is left to close.
      if (failed && code === 'message.not_found') {
        setStoredDraft((current) => (isSession(current, failed) ? null : current));
      }
    },
  });
  const { mutate, reset } = edit;

  const start = (message: Pick<MessageResponse, 'id' | 'seq' | 'body' | 'version'>) => {
    // An open draft is never replaced silently: the feed disables Edit on other rows meanwhile.
    if (draft !== null) return;
    reset();
    sessionRef.current += 1;
    setStoredDraft({
      session: sessionRef.current,
      channelId,
      messageId: message.id,
      seq: message.seq,
      ...decodeMentions(message.body, nameOf),
      version: message.version,
      latest: null,
      latestStatus: 'idle',
    });
  };

  const close = () => {
    reset();
    setStoredDraft(null);
  };

  const setText = (text: string) => {
    setStoredDraft((current) =>
      // A mention that was deleted is forgotten: the same name typed again by hand is text.
      current ? { ...current, text, picks: keepPresentPicks(text, current.picks) } : current,
    );
    if (edit.isError) reset();
  };

  const saveAt = (current: EditingDraft, version: number) => {
    const variables: MessagesUpdateMutationVariables = {
      channelId: current.channelId,
      messageId: current.messageId,
      data: { body: bodyOf(current), version },
    };
    savingRef.current.set(variables, current);
    mutate(variables);
  };

  const save = () => {
    if (draft) saveAt(draft, draft.version);
  };

  /** The user chose to save over the newer stored version: only now does the base move. */
  const saveOverLatest = () => {
    const latest = draft?.latest;
    if (!draft || !latest) return;
    setStoredDraft({ ...draft, version: latest.version });
    saveAt(draft, latest.version);
  };

  const retryLatest = () => {
    if (draft) loadLatest(draft);
  };

  return {
    draft,
    /** The length the server checks: a mention is longer stored than shown. */
    bodyLength: draft ? bodyOf(draft).length : 0,
    isSaving: edit.isPending,
    saveError: edit.isError ? edit.error : null,
    start,
    close,
    setText,
    save,
    saveOverLatest,
    retryLatest,
  };
}

export type MessageEditing = ReturnType<typeof useMessageEditing>;
