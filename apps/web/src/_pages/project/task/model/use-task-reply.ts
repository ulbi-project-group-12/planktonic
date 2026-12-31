import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import {
  getApiErrorCode,
  getSessionStamp,
  isAnswerLost,
  threadsCreate,
  withinTime,
} from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { isThreadRefusal, nextMoment, type TaskThreadView, type ThreadReader } from './task-thread';

const SEND_TIMEOUT_MS = 30_000;

interface UseTaskReplyOptions {
  target: { channelId: string; rootId: string } | null;
  reader: ThreadReader | null;
  view: TaskThreadView | null | undefined;
  /** The api has stored the reply; called before it shows. */
  onSent: () => void;
}

/**
 * The reply field of the discussion. The text belongs to the card, not to the thread: it stays when
 * the thread is refused. One key per text: a text sent again after a lost answer is posted once.
 */
export function useTaskReply({ target, reader, view, onSent }: UseTaskReplyOptions) {
  const [text, setText] = useState('');
  const [error, setError] = useState<unknown>(null);
  /** The reply whose answer was lost: a read or an event may still show that it is posted. */
  const [lost, setLost] = useState<{ body: string; clientMsgId: string } | null>(null);
  const [forbiddenAt, setForbiddenAt] = useState<number | null>(null);
  const keysRef = useRef(new Map<string, string>());
  // Not the state of the mutation: two presses may come before the next render.
  const isSendingRef = useRef(false);
  const send = useMutation({
    mutationFn: (reply: { channelId: string; rootId: string; clientMsgId: string; body: string }) =>
      withinTime(SEND_TIMEOUT_MS, (signal) =>
        threadsCreate(
          reply.channelId,
          reply.rootId,
          { clientMsgId: reply.clientMsgId, body: reply.body },
          { signal },
        ),
      ),
  });

  const isPosted = (clientMsgId: string) =>
    view?.replies.some((reply) => reply.clientMsgId.toLowerCase() === clientMsgId) ?? false;
  if (lost && isPosted(lost.clientMsgId) && !send.isPending) {
    setLost(null);
    setError(null);
    if (text === lost.body) setText('');
  }

  const isForbidden = forbiddenAt !== null && !(view && view.askedAt > forbiddenAt);
  const isTooLong = text.length > MESSAGE_BODY_MAX_LENGTH;
  const canSend = target !== null && !!view && text.trim() !== '' && !isTooLong && !isForbidden;

  const submit = () => {
    if (!canSend || !reader || isSendingRef.current) return;
    const body = text;
    const known = keysRef.current.get(body);
    const clientMsgId = known !== undefined && !isPosted(known) ? known : uuidv7();
    keysRef.current.set(body, clientMsgId);
    const stamp = getSessionStamp();
    const sentAt = nextMoment();
    isSendingRef.current = true;
    setError(null);
    // Callbacks of this call, not of the hook: they do not run once the card is closed.
    send.mutate(
      { channelId: target.channelId, rootId: target.rootId, clientMsgId, body },
      {
        onSuccess: (reply) => {
          if (stamp !== getSessionStamp()) return;
          keysRef.current.delete(body);
          setLost(null);
          setText('');
          onSent();
          reader.addOwn(reply);
        },
        onError: (failure) => {
          if (stamp !== getSessionStamp()) return;
          const code = getApiErrorCode(failure)?.code;
          // The key stays otherwise: an earlier try with it may have been stored.
          if (code === 'message.client_msg_id_reused') keysRef.current.delete(body);
          if (isAnswerLost(failure)) setLost({ body, clientMsgId });
          if (code === 'message.send_forbidden') {
            setForbiddenAt(nextMoment());
          } else if (!isThreadRefusal(failure) || !reader.refuse(sentAt)) {
            setError(failure);
          }
        },
        onSettled: () => {
          isSendingRef.current = false;
        },
      },
    );
  };

  return {
    text,
    setText,
    submit,
    canSend,
    isSending: send.isPending,
    isTooLong,
    isForbidden,
    error,
    dismissError: () => {
      setError(null);
    },
  };
}
