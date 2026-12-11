'use client';

import { useFormatter, useTranslations } from 'next-intl';
import {
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SubmitEvent,
} from 'react';
import { LoaderCircle, Lock, Send } from 'lucide-react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { useChannelMembers } from '@/entities/channel';
import { useAuthMe } from '@/shared/api';
import { cn, uuidv7 } from '@/shared/lib';
import { useApiErrorText } from '@/shared/api';
import { Button } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import {
  addPendingChannelSend,
  setChannelDraft,
  setChannelMentions,
  useComposerDraft,
  useComposerMentions,
  usePendingChannelSends,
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
} from '../model/mention-input';
import { useSendMessage } from '../model/messages';
import { useScheduleMessage } from '../model/scheduled-messages';
import { ComposerToolbar } from './composer-toolbar';
import { MentionSuggestions, mentionOptionId } from './mention-suggestions';
import { ScheduleSendMenu } from './schedule-send-menu';

// The counter appears at 80% of the limit (3200 of 4000).
const COUNTER_THRESHOLD = Math.floor(MESSAGE_BODY_MAX_LENGTH * 0.8);
const MIN_HEIGHT_PX = 60;
const MAX_HEIGHT_PX = 160;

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
  /** Called when a message is submitted and the optimistic row is created. */
  onSend?: () => void;
  /** Receives the message textarea, so the feed can return focus to it. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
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
  onSend,
  inputRef,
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
  const format = useFormatter();
  const errorText = useApiErrorText();
  const pendingSends = usePendingChannelSends(draftKey);
  const isSending = pendingSends.some((row) => row.status === 'pending');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const [activeFormat, setActiveFormat] = useState<MarkdownFormat | null>(null);
  const textareaId = useId();
  const mentionPicks = useComposerMentions(draftKey);
  // The caret as of the last change or selection, per draft: the composer is not remounted
  // when the channel changes.
  const [caret, setCaret] = useState<{ key: string; position: number } | null>(null);
  // The `@` whose list was closed with Escape: it stays closed until another `@` is typed.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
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
  );
  const currentUserId = useAuthMe().data?.id;
  const candidates = useMemo<MentionCandidate[]>(() => {
    const people =
      mentionSource?.kind === 'people'
        ? mentionSource.people
        : (roster.data?.members ?? []).map(({ userId, name }) => ({ userId, name }));
    // Mentioning yourself notifies nobody (the server drops it), so you are not offered.
    return people.filter((person) => person.userId !== currentUserId);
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
  const sendDisabled = isArchived || trimmed === '' || overLimit;
  const inputDisabled = isArchived;

  const lengthErrorId = `${textareaId}-length`;
  const describedBy = overLimit ? lengthErrorId : undefined;

  const adjustHeight = () => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, MIN_HEIGHT_PX), MAX_HEIGHT_PX);
    textarea.style.height = `${String(nextHeight)}px`;
    textarea.style.overflowY = textarea.scrollHeight > MAX_HEIGHT_PX ? 'auto' : 'hidden';
  };

  useLayoutEffect(() => {
    adjustHeight();
  }, [draft, draftKey]);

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
    setChannelDraft(draftKey, next);
    setActiveFormat(null);
    setCaret({ key: draftKey, position: event.target.selectionStart });
    setActiveIndex(0);
    const nextTrigger = findMentionTrigger(next, event.target.selectionStart);
    if (nextTrigger?.start !== dismissedAt) setDismissedAt(null);
    const kept = keepPresentPicks(next, mentionPicks);
    if (kept.length !== mentionPicks.length) setChannelMentions(draftKey, kept);
  };

  const pickMention = (option: MentionCandidate) => {
    if (!trigger || caret === null) return;
    const label = option.userId === HERE_PICK_ID ? HERE_PICK_ID : option.name;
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
    // One key per logical message; Retry on the failed row reuses it.
    const clientMsgId = uuidv7();
    // Not redundant with the mutation's `onMutate`: that one runs a microtask later, and the
    // optimistic row must appear in the same commit that clears the draft.
    addPendingChannelSend(draftKey, {
      clientMsgId,
      body,
      createdAt: Date.now(),
      status: 'pending',
    });
    if (onSubmitMessage) onSubmitMessage(clientMsgId, body);
    else send.mutate({ channelId, data: { clientMsgId, body } });
    setChannelDraft(draftKey, '');
    setChannelMentions(draftKey, []);
    onSend?.();
  };

  /**
   * Schedules the draft (UL-201). The draft is cleared only once the server has it, so a refusal
   * (archived channel, a time that passed meanwhile) loses no text.
   */
  const handleSchedule = async (sendAt: Date): Promise<boolean> => {
    if (sendDisabled || schedule.isPending) return false;
    const body = draft;
    try {
      await schedule.mutateAsync({
        channelId,
        data: { clientMsgId: uuidv7(), body, sendAt: sendAt.toISOString() },
      });
    } catch (error) {
      toast({ palette: 'danger', title: tSchedule('failed'), description: errorText(error) });
      return false;
    }
    setChannelDraft(draftKey, '');
    setChannelMentions(draftKey, []);
    toast({
      palette: 'success',
      title: tSchedule('scheduled', { time: format.dateTime(sendAt, 'dateTime') }),
    });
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
        setDismissedAt(trigger.start);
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
        className={cn(
          'relative overflow-hidden rounded-lg border bg-surface transition-colors',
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
        />
        <div className="border-t border-line" />
        <div className="relative">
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
            className="w-full min-h-[60px] max-h-[160px] resize-none bg-transparent px-3 py-2.5 text-body-s leading-5 text-fg-primary outline-none placeholder:text-fg-muted disabled:cursor-not-allowed"
          />
          {isArchived && draft === '' ? (
            <div className="pointer-events-none absolute inset-0 flex items-center gap-2 px-3 py-2.5 text-fg-muted">
              <Lock className="size-4 shrink-0" aria-hidden />
              <span>{t('archived')}</span>
            </div>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <span className="hidden text-caption text-fg-muted desktop-s:inline">
            {t('keyboardHint')}
          </span>
          <div className="ml-auto flex items-center gap-2">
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
              aria-busy={isSending || undefined}
              aria-label={isSending ? t('sending') : t('send')}
            >
              {isSending ? <LoaderCircle className="animate-spin" /> : <Send className="inline" />}
              <span className="hidden desktop-s:inline">
                {isSending ? t('sending') : t('send')}
              </span>
            </Button>
            {/* A scheduled message is a channel message: none for a thread reply (UL-243). */}
            {onSubmitMessage === undefined ? (
              <ScheduleSendMenu
                disabled={sendDisabled}
                pending={schedule.isPending}
                onSchedule={handleSchedule}
              />
            ) : null}
          </div>
        </div>
      </div>
      {overLimit ? (
        <p id={lengthErrorId} className="text-caption text-danger">
          {t('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })}
        </p>
      ) : null}
    </form>
  );
}
