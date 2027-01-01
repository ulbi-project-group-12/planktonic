'use client';

import { useFormatter, useTranslations } from 'next-intl';
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SubmitEvent,
} from 'react';
import { LoaderCircle, Lock, Paperclip, Send } from 'lucide-react';
import {
  MESSAGE_ATTACHMENTS_MAX,
  MESSAGE_BODY_MAX_LENGTH,
  type ScheduledMessageResponse,
} from '@app/contracts';
import { useChannelMembers } from '@/entities/channel';
import { getSessionStamp, SessionRefreshError, useAuthMe } from '@/shared/api';
import { cn, uuidv7 } from '@/shared/lib';
import { ComposerAttachments, RetryAllUploads, useFileUploads } from '@/features/upload-files';
import { useApiErrorText } from '@/shared/api';
import { Button, Modal, Tooltip, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  addPendingChannelSend,
  clearChannelDraftIf,
  getScheduleAttempt,
  hasDraftFiles,
  isSameMessage,
  noteDraftFiles,
  noteThreadChannel,
  requestToName,
  type ScheduleAttempt,
  setChannelDraft,
  setChannelMentions,
  setScheduleAttempt,
  useComposerDraft,
  useComposerMentions,
  usePendingChannelSends,
  useScheduleAttempt,
} from '../model/composer-drafts';
import { applyMarkdownFormat, type MarkdownFormat } from '../model/markdown-format';
import {
  encodeMentions,
  filterMentionCandidates,
  findMentionTrigger,
  HERE_PICK_ID,
  insertMention,
  keepPresentPicks,
  type MentionCandidate,
  withMentionLabels,
} from '../model/mention-input';
import { useSendMessage } from '../model/messages';
import { OfflineError } from '../model/outgoing-messages';
import {
  askForScheduled,
  browserTimeZone,
  findInScheduledList,
  mayBeScheduled,
  useInvalidateScheduled,
  useScheduleMessage,
} from '../model/scheduled-messages';
import { isTypingChange, useTypingSender } from '../model/typing';
import { ComposerToolbar } from './composer-toolbar';
import { MentionSuggestions, mentionOptionId } from './mention-suggestions';
import { ScheduleSendMenu } from './schedule-send-menu';

// The counter appears at 80% of the limit (3200 of 4000).
const COUNTER_THRESHOLD = Math.floor(MESSAGE_BODY_MAX_LENGTH * 0.8);
const MAX_HEIGHT_PX = 160;
// The `@` suggestions reuse a roster read this recent instead of fetching it for every `@`.
const ROSTER_STALE_MS = 60_000;

/**
 * Gives the focus of a closed window to the message field. If that is gone or read-only by then (the
 * channel was archived, or closed to the user), to the heading of the page, so that the keyboard and
 * a screen reader go on from there. Focus that somebody else has taken meanwhile stays.
 */
function returnFocus(field: HTMLTextAreaElement | null): void {
  if (document.activeElement !== null && document.activeElement !== document.body) return;
  if (field && !field.disabled) {
    field.focus();
    return;
  }
  const target =
    document.querySelector<HTMLElement>('main h1') ?? document.querySelector<HTMLElement>('main');
  if (target === null) return;
  if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
  target.focus();
}

/**
 * Who the `@` suggestions offer (UL-253). A project channel loads its roster (the whole project
 * for a PUBLIC channel) when the first `@` is typed; a DM or group passes its participants.
 */
export type MentionSource =
  | { kind: 'channel'; workspaceSlug: string }
  | { kind: 'people'; people: readonly MentionCandidate[]; offerHere: boolean };

interface MessageComposerProps {
  channelId: string;
  channelName: string;
  isArchived: boolean;
  /**
   * The place it sends to is not confirmed since a reconnect (UL-1120): the person goes on typing
   * and attaching, and nothing is sent or scheduled until it is.
   */
  isWaiting?: boolean;
  /** Called when a message is submitted and the optimistic row is created. */
  onSend?: () => void;
  /** Receives the message textarea, so the feed can return focus to it. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** Receives the composer's file queue, so files dropped on the channel area join it (UL-271). */
  addFilesRef?: RefObject<((files: Iterable<File>) => void) | null>;
  /**
   * Where the draft and the unconfirmed sends live; the channel id by default. The thread panel
   * (UL-243) passes the thread's own key, so a reply draft and the channel draft never mix.
   */
  draftKey?: string;
  /** Sends the message instead of the channel send, for example as a thread reply (UL-243). */
  onSubmitMessage?: (clientMsgId: string, body: string) => void;
  /** Placeholder instead of "Message #channel". */
  placeholder?: string;
  /** Where the `@` suggestions come from; without it only `@here` is offered. */
  mentionSource?: MentionSource;
}

/**
 * Multiline channel composer with Markdown toolbar, per-channel drafts, auto-growing textarea,
 * character counter and keyboard shortcuts.
 */
export function MessageComposer({
  channelId,
  channelName,
  isArchived,
  isWaiting = false,
  onSend,
  inputRef,
  addFilesRef,
  draftKey = channelId,
  onSubmitMessage,
  placeholder,
  mentionSource,
}: MessageComposerProps) {
  const t = useTranslations('chat.composer');
  const draft = useComposerDraft(draftKey);
  const send = useSendMessage();
  const schedule = useScheduleMessage(channelId);
  const tSchedule = useTranslations('chat.schedule');
  const tCommon = useTranslations('common.actions');
  const tConnection = useTranslations('chat.connection.banner');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const typing = useTypingSender(channelId);
  const pendingSends = usePendingChannelSends(draftKey);
  const isSending = pendingSends.some((row) => row.status === 'pending');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const invalidateScheduled = useInvalidateScheduled(channelId);
  // From the store, not from the mutation: the request may have been started before the channel was
  // left and opened again.
  const scheduleBusy = useScheduleAttempt(draftKey)?.busy ?? false;
  const [focused, setFocused] = useState(false);
  const [activeFormat, setActiveFormat] = useState<MarkdownFormat | null>(null);
  const textareaId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    uploads,
    add: addUploads,
    remove: removeUpload,
    retry: retryUpload,
    retryAll: retryAllUploads,
    clear: clearUploads,
  } = useFileUploads({ channelId }, undefined, { max: MESSAGE_ATTACHMENTS_MAX });
  // How many files of the last pick or drop did not fit into the message (UL-867), per channel:
  // the app remounts the page for another channel, but nothing here relies on it.
  const [skipped, setSkipped] = useState({ channelId, count: 0, pick: 0 });
  // Not over an empty list: a channel left and opened again has no files any more.
  const skippedCount = skipped.channelId === channelId && uploads.length > 0 ? skipped.count : 0;
  const addFiles = useCallback(
    (files: Iterable<File>) => {
      const { skipped: count } = addUploads(files);
      setSkipped(({ pick }) => ({ channelId, count, pick: pick + 1 }));
    },
    [addUploads, channelId],
  );
  // Files go with the message once uploaded (UL-263); a send waits while any is still uploading,
  // and while any failed: the message must not go out without it unnoticed (UL-867).
  const readyFileIds = uploads.flatMap((upload) =>
    upload.status === 'ready' ? [upload.file.id] : [],
  );
  const uploading = uploads.some((upload) => upload.status === 'uploading');
  const failedCount = uploads.filter((upload) => upload.status === 'error').length;
  useImperativeHandle(addFilesRef, () => addFiles, [addFiles]);
  // A thread reply carries no files (UL-242), so a composer with its own send shows no file UI.
  const filesAllowed = onSubmitMessage === undefined;
  const mentionPicks = useComposerMentions(draftKey);
  // The caret as of the last change or selection, per draft: a composer that is
  // given another one must not take it over.
  const [caret, setCaret] = useState<{ key: string; position: number } | null>(null);
  // The `@` whose list was closed with Escape: it stays closed until another `@` is typed.
  const [dismissed, setDismissed] = useState<{ key: string; start: number } | null>(null);
  const dismissedAt = dismissed?.key === draftKey ? dismissed.start : null;
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = `${textareaId}-mentions`;

  const trigger =
    focused && !isArchived && caret?.key === draftKey
      ? findMentionTrigger(draft, caret.position)
      : null;
  const fromChannel = mentionSource?.kind === 'channel';
  const roster = useChannelMembers(
    fromChannel ? mentionSource.workspaceSlug : '',
    channelId,
    fromChannel && trigger !== null,
    ROSTER_STALE_MS,
  );
  const currentUserId = useAuthMe().data?.id;
  const candidates = useMemo<MentionCandidate[]>(() => {
    const people =
      mentionSource?.kind === 'people'
        ? mentionSource.people
        : (roster.data?.members ?? []).map(({ userId, name }) => ({ userId, name }));
    // Mentioning yourself notifies nobody (the server drops it), so you are not offered.
    return withMentionLabels(people.filter((person) => person.userId !== currentUserId));
  }, [mentionSource, roster.data, currentUserId]);
  const offerHere = mentionSource?.kind === 'people' ? mentionSource.offerHere : true;
  const options =
    trigger === null || trigger.start === dismissedAt
      ? []
      : filterMentionCandidates(candidates, trigger.query, offerHere);
  const listOpen = options.length > 0;
  const active = Math.min(activeIndex, options.length - 1);

  // What the server gets: the picked `@Name` as `<@userId>`; the limit applies to this text.
  const body = useMemo(() => encodeMentions(draft, mentionPicks), [draft, mentionPicks]);

  const length = body.length;
  const overLimit = length > MESSAGE_BODY_MAX_LENGTH;
  const showCounter = length >= COUNTER_THRESHOLD;
  const trimmed = draft.trim();
  const sendDisabled =
    isArchived ||
    isWaiting ||
    (trimmed === '' && readyFileIds.length === 0) ||
    overLimit ||
    uploading ||
    failedCount > 0;
  const sendWaitText = isArchived
    ? null
    : failedCount > 0
      ? t('sendWaitsForFiles', { count: failedCount })
      : uploading
        ? t('sendWaitsForUploads')
        : scheduleBusy
          ? t(scheduleBusy === 'asking' ? 'sendWaitsForCheck' : 'sendWaitsForSchedule')
          : isWaiting
            ? t('sendWaitsForPage')
            : null;
  const inputDisabled = isArchived;
  // A scheduled message is text only (UL-201: no attachments), so files in the composer, ready or
  // not, keep it off until they are sent or removed.
  const scheduleDisabled = sendDisabled || trimmed === '' || uploads.length > 0;

  const lengthErrorId = `${textareaId}-length`;
  const sendWaitId = `${textareaId}-send-wait`;
  const describedBy =
    [overLimit ? lengthErrorId : null, sendWaitText === null ? null : sendWaitId]
      .filter((id) => id !== null)
      .join(' ') || undefined;

  const adjustHeight = () => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    const nextHeight = Math.min(textarea.scrollHeight, MAX_HEIGHT_PX);
    textarea.style.height = `${String(nextHeight)}px`;
    textarea.style.overflowY = textarea.scrollHeight > MAX_HEIGHT_PX ? 'auto' : 'hidden';
  };

  useLayoutEffect(() => {
    adjustHeight();
  }, [draft, draftKey]);

  // The same text takes other lines in another width: the phone is turned, a panel opens (UL-855).
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || typeof ResizeObserver === 'undefined') return undefined; // jsdom
    let width = textarea.offsetWidth;
    const observer = new ResizeObserver(() => {
      // The height is set below: only a new width counts, or this would answer itself.
      if (textarea.offsetWidth === width) return;
      width = textarea.offsetWidth;
      // At once, not in the next frame: the feed sees the turn and the new height as one change of
      // its size. A second one a frame later came while it settled, and it lost its end.
      adjustHeight();
    });
    observer.observe(textarea);
    return () => {
      observer.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    const textarea = textareaRef.current;
    if (!pending || !textarea) return;
    textarea.focus();
    textarea.setSelectionRange(pending.start, pending.end);
    pendingSelectionRef.current = null;
  }, [draft]);

  const handleChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = event.target.value;
    // Only adding text counts as typing (UL-241), a selection replaced by shorter text included;
    // deleting or clearing the field does not.
    const { inputType } = event.nativeEvent as Partial<InputEvent>;
    if (isTypingChange(inputType, draft, next)) typing.typed();
    setChannelDraft(draftKey, next);
    setActiveFormat(null);
    setCaret({ key: draftKey, position: event.target.selectionStart });
    setActiveIndex(0);
    const nextTrigger = findMentionTrigger(next, event.target.selectionStart);
    if (nextTrigger?.start !== dismissedAt) setDismissed(null);
    const kept = keepPresentPicks(next, mentionPicks);
    if (kept.length !== mentionPicks.length) setChannelMentions(draftKey, kept);
  };

  const pickMention = (option: MentionCandidate) => {
    if (!trigger || caret === null) return;
    const label = option.userId === HERE_PICK_ID ? HERE_PICK_ID : (option.label ?? option.name);
    const result = insertMention(draft, trigger, caret.position, label);
    setChannelDraft(draftKey, result.value);
    setChannelMentions(draftKey, [
      ...mentionPicks.filter((pick) => pick.label !== label),
      { label, userId: option.userId },
    ]);
    setCaret({ key: draftKey, position: result.caret });
    setActiveIndex(0);
    pendingSelectionRef.current = { start: result.caret, end: result.caret };
  };

  const handleSubmit = (event?: SubmitEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (sendDisabled) return;
    const attempt = getScheduleAttempt(draftKey);
    if (attempt?.busy) return;
    if (attempt === undefined || (attempt.told && !isSameMessage(attempt, body, readyFileIds))) {
      submit(uuidv7());
    } else void submitInDoubt(attempt);
  };

  /**
   * One key per logical message; Retry on the failed row reuses it. `sharesScheduledKey`: an earlier
   * request that schedules it may still go through, so a failure of this one does not mean "not sent".
   * The row then keeps what is in the field, should that request have gone out with another text.
   */
  const submit = (clientMsgId: string, sharesScheduledKey = false) => {
    // A message of files alone has no text; text with only spaces is still sent as typed, with
    // its mentions encoded (UL-253).
    const sentBody = trimmed === '' ? '' : body;
    const attachmentIds = readyFileIds;
    // Not redundant with the mutation's `onMutate`: that one runs a microtask later, and the
    // optimistic row must appear in the same commit that clears the draft.
    addPendingChannelSend(draftKey, {
      clientMsgId,
      body: sentBody,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      createdAt: Date.now(),
      status: 'pending',
      ...(sharesScheduledKey
        ? { uncertain: true, draft: { text: draft, mentions: mentionPicks } }
        : {}),
    });
    if (onSubmitMessage) onSubmitMessage(clientMsgId, sentBody);
    else {
      send.mutate({
        channelId,
        data: {
          clientMsgId,
          body: sentBody,
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        },
      });
      clearUploads();
      setSkipped({ channelId, count: 0, pick: 0 });
    }
    // Receivers drop the indicator on this message's `message:new`; the next keystroke starts anew.
    typing.sent();
    setChannelDraft(draftKey, '');
    setChannelMentions(draftKey, []);
    onSend?.();
  };

  // What the composer holds now, for a request that answers later. The visit is a new object each
  // time a channel is opened, so leaving and coming back is seen too; null once the composer is gone.
  const visitRef = useRef<object | null>(null);
  useLayoutEffect(() => {
    visitRef.current = {};
    return () => {
      visitRef.current = null;
    };
  }, [draftKey]);
  useLayoutEffect(() => {
    if (draftKey !== channelId) noteThreadChannel(draftKey, channelId);
  }, [draftKey, channelId]);
  const hasFiles = uploads.length > 0;
  useLayoutEffect(() => {
    noteDraftFiles(draftKey, hasFiles);
    return () => {
      noteDraftFiles(draftKey, false);
    };
  }, [draftKey, hasFiles]);
  const currentRef = useRef({ body, files: '', sendDisabled, submit });
  useLayoutEffect(() => {
    currentRef.current = {
      body,
      files: readyFileIds.join(),
      sendDisabled,
      submit,
    };
  });
  // The question whether to send the draft although an earlier text may still go out. It names that
  // text, which stays while the window fades out.
  const [question, setQuestion] = useState({ isShown: false, text: '', time: '', others: 0 });
  const closeQuestion = () => {
    setQuestion((asked) => ({ ...asked, isShown: false }));
  };
  // The question belongs to its draft: a composer that is given another one closes it for good.
  const [questionKey, setQuestionKey] = useState(draftKey);
  if (questionKey !== draftKey) {
    setQuestionKey(draftKey);
    closeQuestion();
  }

  /**
   * Whether the draft of this request is gone: the screen is the next person's by now, or the author
   * has left the channel and the text went with it (UL-1021). Then there is nothing to note or say.
   */
  const isDropped = (running: ScheduleAttempt, stamp: ReturnType<typeof getSessionStamp>) =>
    stamp !== getSessionStamp() || getScheduleAttempt(draftKey) !== running;

  /**
   * Send while the draft may be scheduled already (UL-1039): asks the server first. If it has the
   * message, nothing is sent. "Not there" may change a moment later, so the same message goes out
   * under the same key: the server then makes one of the two. Another text or files must not share
   * the key (the earlier text could be taken for it), so the author decides. Without a clear answer
   * nothing is sent and the text stays.
   */
  const submitInDoubt = async (attempt: ScheduleAttempt) => {
    const visit = visitRef.current;
    const files = readyFileIds.join();
    const stamp = getSessionStamp();
    const running = { ...attempt, busy: 'asking' } as const;
    setScheduleAttempt(draftKey, running);
    let stored;
    try {
      stored = await askForScheduled(channelId, attempt);
    } catch (error) {
      if (isDropped(running, stamp)) return;
      setScheduleAttempt(draftKey, { ...attempt, busy: false });
      toast({
        palette: 'danger',
        title: tSchedule('notSent'),
        description: withReason(error, tSchedule('notSentUnclear')),
      });
      return;
    }
    if (isDropped(running, stamp)) return;
    if (stored !== undefined) {
      void invalidateScheduled();
      settleScheduled(stored, 'send');
      return;
    }
    setScheduleAttempt(draftKey, { ...attempt, busy: false });
    const current = currentRef.current;
    const left = visitRef.current !== visit;
    if (left || current.sendDisabled || current.body !== body || current.files !== files) {
      toast({
        palette: 'warning',
        title: tSchedule('notSent'),
        description: tSchedule(left ? 'notSentLeft' : 'notSentChanged'),
      });
    } else if (isSameMessage(attempt, body, readyFileIds)) {
      // The outgoing row carries the key and the doubt from here on.
      setScheduleAttempt(draftKey, undefined);
      current.submit(attempt.clientMsgId, true);
    } else {
      const { named, others } = requestToName(attempt, body);
      setQuestion({
        isShown: true,
        text: named?.text.trim() ?? '',
        // A time that has passed is no longer the time it would go out.
        time: named && Date.parse(named.sendAt) > Date.now() ? sendTime(named) : '',
        others,
      });
    }
  };

  /** The author sends another text knowing that the earlier one may still go out. */
  const submitAnyway = () => {
    closeQuestion();
    const attempt = getScheduleAttempt(draftKey);
    if (sendDisabled || attempt?.busy) return;
    if (attempt) setScheduleAttempt(draftKey, { ...attempt, told: true });
    submit(uuidv7());
  };

  /**
   * Clears the field if the channel's draft, as it is now, is exactly the stored message: no other
   * text, no files beside it. The channel may have been left and opened again since.
   */
  const clearStored = (stored: ScheduledMessageResponse): boolean => {
    if (hasDraftFiles(draftKey) || !clearChannelDraftIf(draftKey, stored.body)) return false;
    typing.sent();
    return true;
  };

  /**
   * The server has the message of an earlier request: says what became of it and clears the field if
   * that is what it holds now. Anything else (a corrected typo, more typed since, a file) stays.
   */
  const settleScheduled = (stored: ScheduledMessageResponse, action: 'send' | 'schedule') => {
    setScheduleAttempt(draftKey, undefined);
    const cleared = clearStored(stored);
    const waits = stored.status === 'pending' || stored.status === 'sending';
    const details = [
      stored.status === 'failed'
        ? errorText({ code: stored.failureCode ?? 'server.internal' })
        : null,
      cleared ? null : tSchedule('textStays'),
      cleared || stored.status === 'sent' ? null : tSchedule('changeHint'),
      cleared && stored.status === 'failed' ? tSchedule('textInList') : null,
      cleared && waits && action === 'send' ? tSchedule('sendNowHint') : null,
    ].filter((text) => text !== null);
    toast({
      palette: stored.status === 'failed' ? 'danger' : 'info',
      title: waits
        ? tSchedule('alreadyScheduled', { time: sendTime(stored) })
        : tSchedule(stored.status === 'sent' ? 'alreadySent' : 'notSentInTime'),
      description: details.join(' ') || undefined,
    });
  };

  /** A refusal of the last request has a reason to name; a lost answer has none. */
  const withReason = (error: unknown, text: string) =>
    mayBeScheduled(error, false) ? text : `${reasonText(error)} ${text}`;

  const reasonText = (error: unknown) => {
    if (error instanceof OfflineError) return `${tConnection('offline.title')}.`;
    // The api was not reached with a valid token: it did not answer with an error of its own.
    if (error instanceof SessionRefreshError) return errorText({ code: 'service.unavailable' });
    return errorText(error);
  };

  const sendTime = ({ sendAt }: Pick<ScheduledMessageResponse, 'sendAt'>) =>
    format.dateTime(new Date(sendAt), 'dateTime', { timeZone: browserTimeZone() });

  /**
   * Schedules the draft (UL-201). The draft is cleared only once the server has it, so a refusal
   * (archived channel, a time that passed meanwhile) loses no text.
   */
  const handleSchedule = async (sendAt: Date): Promise<boolean> => {
    const last = getScheduleAttempt(draftKey);
    if (scheduleDisabled || last?.busy) return false;
    // After a lost answer the same key again, whatever the text and the time are now: the server
    // gives the stored message back, or stores this one if it has none (UL-1039).
    const attempt = {
      clientMsgId: last?.clientMsgId ?? uuidv7(),
      requests: [...(last?.requests ?? []), { body, text: draft, sendAt: sendAt.toISOString() }],
    };
    const running = { ...attempt, busy: 'scheduling' } as const;
    setScheduleAttempt(draftKey, running);
    const stamp = getSessionStamp();
    let stored;
    try {
      stored = await schedule.mutateAsync({
        channelId,
        data: { clientMsgId: attempt.clientMsgId, body, sendAt: sendAt.toISOString() },
      });
    } catch (error) {
      if (isDropped(running, stamp)) return false;
      if (!mayBeScheduled(error, last !== undefined)) {
        setScheduleAttempt(draftKey, undefined);
        toast({ palette: 'danger', title: tSchedule('failed'), description: reasonText(error) });
        return false;
      }
      const found = await findInScheduledList(channelId, attempt.clientMsgId);
      if (isDropped(running, stamp)) return false;
      if (found !== undefined) {
        settleScheduled(found, 'schedule');
        return true;
      }
      setScheduleAttempt(draftKey, { ...attempt, busy: false });
      toast({
        palette: 'warning',
        title: tSchedule('unconfirmed'),
        description: withReason(error, tSchedule('unconfirmedHint')),
      });
      return false;
    }
    if (isDropped(running, stamp)) return false;
    const isEarlier =
      last !== undefined &&
      (stored.status !== 'pending' ||
        stored.body !== body ||
        Date.parse(stored.sendAt) !== sendAt.getTime());
    if (isEarlier) {
      settleScheduled(stored, 'schedule');
      return true;
    }
    setScheduleAttempt(draftKey, undefined);
    clearStored(stored);
    toast({ palette: 'success', title: tSchedule('scheduled', { time: sendTime(stored) }) });
    return true;
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // keyCode 229: Safari reports the Enter that confirms an IME candidate after
    // compositionend, with isComposing already false.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal Safari gives here
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    // The open suggestion list takes the arrows, Enter, Tab and Escape before anything else:
    // Enter picks the person and does not send.
    if (listOpen && !composing) {
      const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
      if (step !== 0) {
        event.preventDefault();
        setActiveIndex((active + step + options.length) % options.length);
        return;
      }
      const option = options[active];
      if (((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') && option) {
        event.preventDefault();
        pickMention(option);
        return;
      }
      if (event.key === 'Escape' && trigger) {
        event.preventDefault();
        setDismissed({ key: draftKey, start: trigger.start });
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !composing) {
      event.preventDefault();
      handleSubmit();
      return;
    }

    const withCtrl = event.ctrlKey || event.metaKey;
    if (!withCtrl || composing) return;

    const format = ((): MarkdownFormat | null => {
      if (event.shiftKey && (event.code === 'Digit8' || event.key === '8' || event.key === '*')) {
        return 'list';
      }
      const key = event.key.toLowerCase();
      if (!event.shiftKey && key === 'b') return 'bold';
      if (!event.shiftKey && key === 'k') return 'link';
      if (!event.shiftKey && key === 'e') return 'code';
      return null;
    })();

    if (format) {
      event.preventDefault();
      handleFormat(format);
    }
  };

  const handleFormat = (format: MarkdownFormat) => {
    const textarea = textareaRef.current;
    if (!textarea || inputDisabled) return;
    const result = applyMarkdownFormat(
      draft,
      textarea.selectionStart,
      textarea.selectionEnd,
      format,
    );
    if (result.value !== draft) {
      setChannelDraft(draftKey, result.value);
      setActiveFormat(result.unwrapped ? null : format);
      const kept = keepPresentPicks(result.value, mentionPicks);
      if (kept.length !== mentionPicks.length) setChannelMentions(draftKey, kept);
    }
    pendingSelectionRef.current = { start: result.selectionStart, end: result.selectionEnd };
  };

  const containerInvalid = overLimit;

  return (
    <form aria-label={t('form')} className="relative flex flex-col gap-1.5" onSubmit={handleSubmit}>
      {listOpen ? (
        <MentionSuggestions
          id={listId}
          options={options}
          activeIndex={active}
          onPick={pickMention}
        />
      ) : null}
      <div
        // On a narrow screen the same parts are re-laid with `order` (UL-855): the field on top,
        // one row of buttons under it; a low screen in landscape puts everything in one row. The
        // layout never depends on focus, so no button moves under a finger (UL-836).
        className={cn(
          'relative overflow-hidden rounded-lg border bg-surface transition-colors',
          'max-desktop-s:flex max-desktop-s:flex-wrap max-desktop-s:items-end max-desktop-s:gap-x-0.5 max-desktop-s:px-1.5 max-desktop-s:pb-1.5 phone-short:py-0.5',
          containerInvalid
            ? 'border-danger'
            : focused && !inputDisabled
              ? 'border-brand-primary ring-3 ring-brand-ring'
              : 'border-line',
          isArchived && 'opacity-60',
        )}
      >
        <ComposerToolbar
          disabled={inputDisabled}
          activeFormat={activeFormat}
          onFormat={handleFormat}
          // Large text: the toolbar shares the row with attach and scrolls, instead of taking
          // a row of its own. The padding, taken back by the margin, keeps the focus rings.
          className="max-desktop-s:order-3 max-desktop-s:-m-[3px] max-desktop-s:min-w-0 max-desktop-s:basis-[156px] max-desktop-s:gap-0.5 max-desktop-s:overflow-x-auto max-desktop-s:p-[3px]"
        />
        <div className="border-t border-line max-desktop-s:hidden" />
        <div className="relative max-desktop-s:order-1 max-desktop-s:basis-full phone-short:order-3 phone-short:min-w-40 phone-short:flex-1 phone-short:basis-0">
          <textarea
            ref={(element) => {
              textareaRef.current = element;
              if (inputRef) inputRef.current = element;
            }}
            id={textareaId}
            aria-label={t('label')}
            // The `@` suggestions (UL-253): the WAI-ARIA combobox pattern, focus stays here.
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={listOpen}
            aria-controls={listOpen ? listId : undefined}
            aria-activedescendant={listOpen ? mentionOptionId(listId, active) : undefined}
            aria-invalid={containerInvalid || undefined}
            aria-describedby={describedBy}
            value={draft}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onSelect={(event) => {
              setCaret({ key: draftKey, position: event.currentTarget.selectionStart });
            }}
            onFocus={() => {
              setFocused(true);
            }}
            onBlur={() => {
              setFocused(false);
            }}
            disabled={inputDisabled}
            placeholder={
              isArchived ? '' : (placeholder ?? t('placeholderInChannel', { channel: channelName }))
            }
            autoComplete="off"
            rows={1}
            // Narrow: 16 px text, or iOS Safari zooms the page on focus; a long placeholder is
            // cut, not wrapped, so it does not make the empty field higher. The lock text of an
            // archived channel needs two lines in portrait, in smaller type.
            className={cn(
              'w-full max-h-[160px] resize-none bg-transparent px-3 py-2.5 text-body-s leading-5 text-fg-primary outline-none placeholder:text-fg-muted disabled:cursor-not-allowed max-desktop-s:block max-desktop-s:px-1 max-desktop-s:text-body max-desktop-s:leading-6 max-desktop-s:placeholder:truncate',
              isArchived
                ? 'min-h-[52px] desktop-s:min-h-[60px] phone-short:min-h-11'
                : 'min-h-11 desktop-s:min-h-[60px]',
              // Landscape: a long draft must not take the whole screen.
              'phone-short:max-h-[68px] phone-short:overflow-y-auto!',
            )}
          />
          {isArchived && draft === '' ? (
            <div className="pointer-events-none absolute inset-0 flex items-center gap-2 px-3 py-2.5 text-fg-muted max-desktop-s:px-1 max-desktop-s:py-1 max-desktop-s:text-body-s phone-short:py-0">
              <Lock className="size-4 shrink-0" aria-hidden />
              <span>{t('archived')}</span>
            </div>
          ) : null}
        </div>
        {filesAllowed ? (
          <div className="max-desktop-s:order-1 max-desktop-s:min-w-0 max-desktop-s:basis-full">
            <ComposerAttachments
              uploads={uploads}
              onRemove={(localId) => {
                removeUpload(localId);
                setSkipped({ channelId, count: 0, pick: 0 });
              }}
              onRetry={retryUpload}
              onRetryAll={retryAllUploads}
              compact
            />
            {/* Mounted before it has a text, and the text anew for every pick: a screen reader
                also reads out the same count twice. */}
            <p
              role="status"
              className={cn(
                'px-3 text-caption text-warning-hover dark:text-warning',
                skippedCount > 0 && 'pb-1',
              )}
            >
              {skippedCount > 0 ? (
                <span key={skipped.pick}>
                  {t('tooManyFiles', { max: MESSAGE_ATTACHMENTS_MAX, count: skippedCount })}
                </span>
              ) : null}
            </p>
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-2 px-3 py-2 max-desktop-s:contents">
          {filesAllowed ? (
            <>
              <Tooltip content={t('attachTooltip')}>
                <Button
                  type="button"
                  size="icon"
                  variant="secondary"
                  className="max-desktop-s:order-2"
                  disabled={inputDisabled}
                  aria-label={t('attach')}
                  onClick={() => {
                    fileInputRef.current?.click();
                  }}
                >
                  <Paperclip />
                </Button>
              </Tooltip>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                data-testid="composer-file-input"
                onChange={(event) => {
                  const { files } = event.target;
                  if (files) addFiles(Array.from(files));
                  // The same file can be picked again after a failure.
                  event.target.value = '';
                }}
              />
            </>
          ) : null}
          {/* On a narrow screen the line under the files says why Send waits. */}
          {sendWaitText !== null && failedCount > 0 ? (
            // With the names: the failed rows may be scrolled out of the list.
            <span
              aria-hidden
              data-testid="send-waits"
              className="hidden min-w-0 flex-col text-caption text-danger desktop-s:flex"
            >
              <span className="truncate">
                {t('filesNotUploaded', {
                  failed: failedCount,
                  total: uploads.length,
                  names: uploads
                    .filter((upload) => upload.status === 'error')
                    .map((upload) => upload.name)
                    .join(', '),
                })}
              </span>
              <span className="truncate">{t('retryOrRemove')}</span>
            </span>
          ) : (
            <span
              aria-hidden={sendWaitText === null ? undefined : true}
              className="hidden min-w-0 text-caption text-fg-muted desktop-s:inline"
            >
              {sendWaitText ?? t('keyboardHint')}
            </span>
          )}
          <div className="ml-auto flex items-center gap-2 max-desktop-s:order-4 max-desktop-s:gap-0.5">
            {/* Beside the reason; on a narrow screen it is under the files. */}
            {filesAllowed ? (
              <RetryAllUploads
                uploads={uploads}
                onClick={retryAllUploads}
                className="max-desktop-s:hidden"
              />
            ) : null}
            {showCounter ? (
              <span className={cn('text-caption text-fg-muted', overLimit && 'text-danger')}>
                {String(length)}/{String(MESSAGE_BODY_MAX_LENGTH)}
              </span>
            ) : null}
            <Button
              type="submit"
              size="l"
              className="w-10 px-0 desktop-s:w-auto desktop-s:px-4"
              disabled={sendDisabled}
              data-loading={isSending || undefined}
              aria-busy={isSending || scheduleBusy !== false || undefined}
              aria-label={isSending ? t('sending') : t('send')}
              aria-describedby={sendWaitText === null ? undefined : sendWaitId}
            >
              {isSending || scheduleBusy ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <Send className="inline" />
              )}
              <span className="hidden desktop-s:inline">
                {isSending ? t('sending') : t('send')}
              </span>
            </Button>
            {/* A scheduled message is a channel message: none for a thread reply (UL-243). */}
            {onSubmitMessage === undefined ? (
              <ScheduleSendMenu
                disabled={scheduleDisabled}
                disabledReason={uploads.length > 0 ? tSchedule('noFiles') : undefined}
                pending={scheduleBusy !== false}
                isWaiting={isWaiting}
                onSchedule={handleSchedule}
              />
            ) : null}
          </div>
        </div>
      </div>
      <Modal
        isShown={question.isShown}
        size="s"
        title={tSchedule('sendAnywayTitle')}
        primaryAction={{ label: tSchedule('sendAnyway'), onClick: submitAnyway }}
        secondaryAction={{
          label: tCommon('cancel'),
          onClick: closeQuestion,
        }}
        onClose={closeQuestion}
        // No trigger opened it: without this the focus falls to the page.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus(textareaRef.current);
        }}
      >
        <div className="flex flex-col gap-2">
          <Typography className="wrap-anywhere line-clamp-6">
            {question.time === ''
              ? tSchedule('sendAnywayTextNoTime', { text: question.text })
              : tSchedule('sendAnywayText', { time: question.time, text: question.text })}
          </Typography>
          {question.others > 0 ? (
            <Typography>{tSchedule('sendAnywayOthers', { count: question.others })}</Typography>
          ) : null}
        </div>
      </Modal>
      {filesAllowed || isWaiting ? (
        <p id={sendWaitId} role="status" className="sr-only">
          {sendWaitText}
        </p>
      ) : null}
      {overLimit ? (
        <p id={lengthErrorId} className="text-caption text-danger">
          {t('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })}
        </p>
      ) : null}
    </form>
  );
}
