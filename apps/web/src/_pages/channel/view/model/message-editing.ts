import { useCallback, useRef, useState } from 'react';
import type { MessageResponse } from '@app/contracts';
import { getApiErrorCode, type MessagesUpdateMutationVariables } from '@/shared/api';
import { fetchLatestMessage, useEditMessage } from './messages';

/** The stored text and version read after a version conflict. */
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
  text: string;
  version: number;
  /** The newest stored version seen since a conflict; never moves `version` by itself. */
  latest: LatestVersion | null;
  latestStatus: 'idle' | 'loading' | 'error';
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
 */
export function useMessageEditing(channelId: string) {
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

  const loadLatest = useCallback((target: SessionTarget) => {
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
        update((current) => {
          const latestStatus = isNewestRequest() ? 'idle' : current.latestStatus;
          // Answers can arrive out of order: an older version never replaces a newer one.
          if (message === null || (current.latest && current.latest.version >= message.version)) {
            return { ...current, latestStatus };
          }
          return {
            ...current,
            latestStatus,
            latest: { body: message.body, version: message.version },
          };
        });
      },
      () => {
        if (isNewestRequest()) update((current) => ({ ...current, latestStatus: 'error' }));
      },
    );
  }, []);

  const edit = useEditMessage({
    onSaved: (_, variables) => {
      const saved = savingRef.current.get(variables);
      if (saved) setStoredDraft((current) => (isSession(current, saved) ? null : current));
    },
    onError: (error, variables) => {
      const failed = savingRef.current.get(variables);
      if (failed && getApiErrorCode(error)?.code === 'message.version_conflict') {
        loadLatest(failed);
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
      text: message.body,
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
    setStoredDraft((current) => (current ? { ...current, text } : current));
    if (edit.isError) reset();
  };

  const saveAt = (current: EditingDraft, version: number) => {
    const variables: MessagesUpdateMutationVariables = {
      channelId: current.channelId,
      messageId: current.messageId,
      data: { body: current.text, version },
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
