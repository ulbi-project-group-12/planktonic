import { useCallback, useRef, useState } from 'react';
import type { MessageResponse } from '@app/contracts';
import { getApiErrorCode } from '@/shared/api';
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

type SessionTarget = Pick<EditingDraft, 'session' | 'messageId' | 'seq'>;

/**
 * The inline-edit session of one channel feed. It lives in the feed, not in the editor, so the
 * draft and the outcome of a save survive the editor unmounting: the row scrolling out of the
 * virtual list, the message leaving the cached pages, or the feed passing through its error state.
 */
export function useMessageEditing(channelId: string) {
  const [storedDraft, setStoredDraft] = useState<EditingDraft | null>(null);
  const draft = storedDraft?.channelId === channelId ? storedDraft : null;
  const sessionRef = useRef(0);
  // The session whose save is in flight: its answer is applied to that session only.
  const savingRef = useRef<SessionTarget | null>(null);
  const latestRequestRef = useRef(0);

  const loadLatest = useCallback(
    (target: SessionTarget) => {
      const request = ++latestRequestRef.current;
      const isNewestRequest = () => request === latestRequestRef.current;
      const update = (change: (current: EditingDraft) => EditingDraft) => {
        setStoredDraft((current) =>
          current?.session === target.session ? change(current) : current,
        );
      };
      update((current) => ({ ...current, latestStatus: 'loading' }));
      fetchLatestMessage(channelId, target.messageId, target.seq).then(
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
    },
    [channelId],
  );

  const edit = useEditMessage(channelId, {
    onSaved: () => {
      const saved = savingRef.current;
      savingRef.current = null;
      if (saved) setStoredDraft((current) => (current?.session === saved.session ? null : current));
    },
    onError: (error) => {
      const failed = savingRef.current;
      savingRef.current = null;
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
    savingRef.current = current;
    mutate({
      channelId,
      messageId: current.messageId,
      data: { body: current.text, version },
    });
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
