'use client';

import { useTranslations } from 'next-intl';
import {
  type RefObject,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type SubmitEvent,
} from 'react';
import { LoaderCircle, Lock, Paperclip, Send } from 'lucide-react';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { cn, uuidv7 } from '@/shared/lib';
import { ComposerAttachments, useFileUploads } from '@/features/upload-files';
import { Button, Tooltip } from '@/shared/ui';
import {
  addPendingChannelSend,
  setChannelDraft,
  useComposerDraft,
  usePendingChannelSends,
} from '../model/composer-drafts';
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
  /** Receives the composer's file queue, so files dropped on the channel area join it (UL-271). */
  addFilesRef?: RefObject<((files: Iterable<File>) => void) | null>;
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
  addFilesRef,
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    uploads,
    add: addFiles,
    remove: removeUpload,
    retry: retryUpload,
    clear: clearUploads,
  } = useFileUploads(channelId);
  // Files go with the message once uploaded (UL-263); a send waits while any is still uploading.
  const readyFileIds = uploads.flatMap((upload) =>
    upload.status === 'ready' ? [upload.file.id] : [],
  );
  const uploading = uploads.some((upload) => upload.status === 'uploading');
  useImperativeHandle(addFilesRef, () => addFiles, [addFiles]);

  const length = draft.length;
  const overLimit = length > MESSAGE_BODY_MAX_LENGTH;
  const showCounter = length >= COUNTER_THRESHOLD;
  const trimmed = draft.trim();
  const sendDisabled =
    isArchived || (trimmed === '' && readyFileIds.length === 0) || overLimit || uploading;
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
    setActiveFormat(null);
  };

  const handleSubmit = (event?: SubmitEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (sendDisabled) return;
    // One key per logical message; Retry on the failed row reuses it.
    const clientMsgId = uuidv7();
    // A message of files alone has no text; text with only spaces is still sent as typed.
    const body = trimmed === '' ? '' : draft;
    const attachmentIds = readyFileIds;
    // Not redundant with the mutation's `onMutate`: that one runs a microtask later, and the
    // optimistic row must appear in the same commit that clears the draft.
    addPendingChannelSend(channelId, {
      clientMsgId,
      body,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      createdAt: Date.now(),
      status: 'pending',
    });
    send.mutate({
      channelId,
      data: { clientMsgId, body, ...(attachmentIds.length > 0 ? { attachmentIds } : {}) },
    });
    setChannelDraft(channelId, '');
    clearUploads();
    onSend?.();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // keyCode 229: Safari reports the Enter that confirms an IME candidate after
    // compositionend, with isComposing already false.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal Safari gives here
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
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
    <form aria-label={t('form')} className="flex flex-col gap-1.5" onSubmit={handleSubmit}>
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
            value={draft}
            onChange={handleChange}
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
        <ComposerAttachments uploads={uploads} onRemove={removeUpload} onRetry={retryUpload} />
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <Tooltip content={t('attachTooltip')}>
            <Button
              type="button"
              size="icon"
              variant="secondary"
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
