import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect } from 'react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import {
  changeDiscussionDraft,
  type DiscussionPlace,
  getDiscussionDraft,
  useDiscussionDraft,
} from '@/entities/task';
import {
  getApiErrorCode,
  getSessionStamp,
  isAnswerLost,
  threadsCreate,
  withinTime,
} from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import {
  isThreadRefusal,
  nextMoment,
  readersOf,
  refuseThread,
  type TaskThreadView,
} from './task-thread';

const SEND_TIMEOUT_MS = 30_000;

const isPostedIn = (view: TaskThreadView | null | undefined, clientMsgId: string) =>
  view?.replies.some((reply) => reply.clientMsgId.toLowerCase() === clientMsgId) ?? false;

/** Notes that `body` is posted. Text typed since then stays. */
function settle(place: DiscussionPlace, body: string): void {
  const { text, keys } = getDiscussionDraft(place);
  changeDiscussionDraft(place, {
    text: text === body ? '' : text,
    keys: Object.fromEntries(Object.entries(keys).filter(([other]) => other !== body)),
    sending: null,
    error: null,
    lost: null,
  });
}

/**
 * Sends the text of the draft. Not a mutation of the card: the answer changes the draft also once
 * the card is closed, and the thread on whichever cards show it by then.
 */
async function send(
  queryClient: QueryClient,
  place: DiscussionPlace,
  view: TaskThreadView,
): Promise<void> {
  const { channelId, rootId } = place;
  const { text: body, keys, sending } = getDiscussionDraft(place);
  // Two presses may come before the next render.
  if (sending !== null) return;
  const known = Object.hasOwn(keys, body) ? keys[body] : undefined;
  const clientMsgId = known !== undefined && !isPostedIn(view, known) ? known : uuidv7();
  changeDiscussionDraft(place, {
    keys: { ...keys, [body]: clientMsgId },
    sending: clientMsgId,
    error: null,
  });
  const stamp = getSessionStamp();
  const sentAt = nextMoment();
  // The draft may be gone by the answer: with its session, or with the channel the person left.
  const isSessionOver = () => stamp !== getSessionStamp();
  const isDraftGone = () => getDiscussionDraft(place).sending !== clientMsgId;
  try {
    const reply = await withinTime(SEND_TIMEOUT_MS, (signal) =>
      threadsCreate(channelId, rootId, { clientMsgId, body }, { signal }),
    );
    if (isSessionOver() || isDraftGone()) return;
    settle(place, body);
    for (const reader of readersOf(channelId, rootId)) reader.addOwn(reply);
  } catch (error) {
    if (isSessionOver()) return;
    const code = getApiErrorCode(error)?.code;
    const isSendForbidden = code === 'message.send_forbidden';
    // Of the thread, not of the draft: it counts also when that is gone.
    const isRefused =
      !isSendForbidden && isThreadRefusal(error) && refuseThread(queryClient, place, sentAt);
    if (isDraftGone()) return;
    // On an open card these two show by themselves; the next one has to be told.
    const isForbidden = isSendForbidden && readersOf(channelId, rootId).length > 0;
    const { keys: kept, lost, forbiddenAt } = getDiscussionDraft(place);
    changeDiscussionDraft(place, {
      sending: null,
      // The key stays otherwise: an earlier try with it may have been stored.
      keys:
        code === 'message.client_msg_id_reused'
          ? Object.fromEntries(Object.entries(kept).filter(([other]) => other !== body))
          : kept,
      lost: isAnswerLost(error) ? { body, clientMsgId } : lost,
      forbiddenAt: isForbidden ? nextMoment() : forbiddenAt,
      error: isForbidden || isRefused ? null : error,
    });
  }
}

/**
 * The reply field of the discussion. The text belongs to the thread and the person, not to the card
 * (`discussion-drafts`): it is there when the card is opened again, and stays when the thread is
 * refused. One key per text: a text sent again after a lost answer is posted once.
 */
export function useTaskReply(
  place: DiscussionPlace | null,
  view: TaskThreadView | null | undefined,
  /** What shows the thread is not confirmed: nothing is sent there now. */
  isWaiting: boolean,
) {
  const { text, sending, error, lost, forbiddenAt } = useDiscussionDraft(place);
  const isSending = sending !== null;
  const queryClient = useQueryClient();

  const isLostPosted = lost !== null && !isSending && isPostedIn(view, lost.clientMsgId);
  useLayoutEffect(() => {
    if (place && lost && isLostPosted) settle(place, lost.body);
  }, [place, lost, isLostPosted]);

  // Only over a thread that shows: a refused one says so itself.
  const isForbidden = forbiddenAt !== null && !!view && view.askedAt <= forbiddenAt;
  const isTooLong = text.length > MESSAGE_BODY_MAX_LENGTH;
  const canSend = !isWaiting && !!view && text.trim() !== '' && !isTooLong && !isForbidden;

  return {
    text,
    setText: (next: string) => {
      if (place) changeDiscussionDraft(place, { text: next });
    },
    submit: () => {
      if (place && view && canSend) void send(queryClient, place, view);
    },
    canSend,
    isSending,
    isTooLong,
    isForbidden,
    error,
    dismissError: () => {
      if (place) changeDiscussionDraft(place, { error: null });
    },
  };
}
