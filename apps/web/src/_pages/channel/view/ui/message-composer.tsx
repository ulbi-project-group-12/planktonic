'use client';

import { useTranslations } from 'next-intl';
import { type RefObject, useId, useLayoutEffect, useRef, useState, type SubmitEvent } from 'react';
import { LoaderCircle, Lock, Send } from 'lucide-react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { cn, uuidv7 } from '@/shared/lib';
import { Button } from '@/shared/ui';
import {
  addPendingChannelSend,
  setChannelDraft,
  setChannelMentions,
  useComposerDraft,
  useComposerMentions,
  usePendingChannelSends,
} from '../model/composer-drafts';
import {
  encodeMentions,
  filterMentionCandidates,
  findMentionQuery,
  insertMention,
  keepPresentMentions,
  type MentionCandidate,
  type PickedMention,
} from '../model/mentions';
import { applyMarkdownFormat, type MarkdownFormat } from '../model/markdown-format';
import { useSendMessage } from '../model/messages';
import { ComposerToolbar } from './composer-toolbar';

// The counter appears at 80% of the limit (3200 of 4000).
const COUNTER_THRESHOLD = Math.floor(MESSAGE_BODY_MAX_LENGTH * 0.8);
const MIN_HEIGHT_PX = 60;
const MAX_HEIGHT_PX = 160;

interface MessageComposerProps {
  channelId: string;
  channelName: string;
  isArchived: boolean;
  /** Called when a message is submitted and the optimistic row is created. */
  onSend?: () => void;
  /** Receives the message textarea, so the feed can return focus to it. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** Who the `@` suggestions offer (UL-253): the people who read this channel. */
  mentionCandidates?: readonly MentionCandidate[];
  /** The signed-in user, never offered as a mention. */
  selfId?: string;
}

const NO_CANDIDATES: readonly MentionCandidate[] = [];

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
  mentionCandidates = NO_CANDIDATES,
  selfId,
}: MessageComposerProps) {
  const t = useTranslations('chat.composer');
  const draft = useComposerDraft(channelId);
  const send = useSendMessage();
  const pendingSends = usePendingChannelSends(channelId);
  const isSending = pendingSends.some((row) => row.status === 'pending');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const [activeFormat, setActiveFormat] = useState<MarkdownFormat | null>(null);
  const textareaId = useId();
  const mentions = useComposerMentions(channelId);
  const [caret, setCaret] = useState(0);
  const [activeMention, setActiveMention] = useState(0);
  // The `@` whose suggestions Escape closed; typing a new `@` opens them again.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  // What goes to the server: picked mentions as `<@userId>` / `<!here>`, the rest as typed.
  const body = encodeMentions(draft, mentions);
  const mentionQuery = isArchived ? null : findMentionQuery(draft, caret);
  const mentionOptions =
    mentionQuery && mentionQuery.start !== dismissedAt
      ? filterMentionCandidates(mentionCandidates, mentionQuery.query, selfId)
      : [];
  const mentionsOpen = focused && mentionOptions.length > 0;
  const activeIndex = Math.min(activeMention, Math.max(mentionOptions.length - 1, 0));
  const listboxId = `${textareaId}-mentions`;
  const optionId = (index: number) => `${listboxId}-${String(index)}`;

  const length = body.length;
  const overLimit = length > MESSAGE_BODY_MAX_LENGTH;
  const showCounter = length >= COUNTER_THRESHOLD;
  const trimmed = body.trim();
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
  }, [draft, channelId]);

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
    setChannelDraft(channelId, next);
    setCaret(event.target.selectionStart);
    setActiveMention(0);
    if (!findMentionQuery(next, event.target.selectionStart)) setDismissedAt(null);
    setActiveFormat(null);
    // A mention whose text was deleted is no longer picked: typing the name again is plain text.
    const present = keepPresentMentions(next, mentions);
    if (present.length !== mentions.length) setChannelMentions(channelId, present);
  };

  const pickMention = (mention: PickedMention) => {
    if (!mentionQuery) return;
    const result = insertMention(draft, mentionQuery.start, caret, mention);
    setChannelDraft(channelId, result.text);
    setChannelMentions(channelId, [
      ...mentions.filter((picked) => picked.label !== mention.label),
      mention,
    ]);
    setCaret(result.caret);
    setActiveMention(0);
    pendingSelectionRef.current = { start: result.caret, end: result.caret };
  };

  const handleSubmit = (event?: SubmitEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (sendDisabled) return;
    // One key per logical message; Retry on the failed row reuses it.
    const clientMsgId = uuidv7();
    // Not redundant with the mutation's `onMutate`: that one runs a microtask later, and the
    // optimistic row must appear in the same commit that clears the draft.
    addPendingChannelSend(channelId, {
      clientMsgId,
      body,
      createdAt: Date.now(),
      status: 'pending',
    });
    send.mutate({ channelId, data: { clientMsgId, body } });
    setChannelDraft(channelId, '');
    setChannelMentions(channelId, []);
    setCaret(0);
    onSend?.();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // keyCode 229: Safari reports the Enter that confirms an IME candidate after
    // compositionend, with isComposing already false.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal Safari gives here
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (mentionsOpen && !composing) {
      // The suggestion list owns these keys while it is open: Enter picks, it does not send.
      const count = mentionOptions.length;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActiveMention((activeIndex + step + count) % count);
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        event.preventDefault();
        const picked = mentionOptions[activeIndex];
        if (picked) pickMention(picked);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedAt(mentionQuery?.start ?? null);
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
      setChannelDraft(channelId, result.value);
      setActiveFormat(result.unwrapped ? null : format);
    }
    pendingSelectionRef.current = { start: result.selectionStart, end: result.selectionEnd };
  };

  const containerInvalid = overLimit;

  return (
    <form aria-label={t('form')} className="relative flex flex-col gap-1.5" onSubmit={handleSubmit}>
      {mentionsOpen ? (
        // Above the composer rather than at the caret: a textarea does not tell where its caret is.
        <ul
          id={listboxId}
          role="listbox"
          aria-label={t('mentionSuggestions')}
          className="absolute right-0 bottom-full left-0 z-10 mb-1 max-h-64 overflow-y-auto rounded-lg border border-line bg-surface p-1 shadow-lg"
        >
          {mentionOptions.map((option, index) => (
            <li
              key={option.kind === 'here' ? 'here' : option.userId}
              id={optionId(index)}
              role="option"
              aria-selected={index === activeIndex}
              className={cn(
                'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-body-s',
                index === activeIndex ? 'bg-brand-subtle text-brand-text' : 'text-fg-primary',
              )}
              // Keeps the focus (and the caret) in the textarea.
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                pickMention(option);
              }}
            >
              <span className="truncate font-semibold">@{option.label}</span>
              {option.kind === 'here' ? (
                <span className="truncate text-caption text-fg-muted">{t('mentionHere')}</span>
              ) : null}
            </li>
          ))}
        </ul>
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
            aria-invalid={containerInvalid || undefined}
            aria-describedby={describedBy}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={mentionsOpen}
            aria-controls={mentionsOpen ? listboxId : undefined}
            aria-activedescendant={mentionsOpen ? optionId(activeIndex) : undefined}
            value={draft}
            onChange={handleChange}
            onSelect={(event) => {
              setCaret(event.currentTarget.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onFocus={() => {
              setFocused(true);
            }}
            onBlur={() => {
              setFocused(false);
            }}
            disabled={inputDisabled}
            placeholder={isArchived ? '' : t('placeholderInChannel', { channel: channelName })}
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
