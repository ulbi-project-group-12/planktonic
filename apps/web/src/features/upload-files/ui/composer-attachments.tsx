'use client';

import { type MouseEvent, useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { AlertCircle, Check, FileText, LoaderCircle, RotateCw, X } from 'lucide-react';
import { useApiErrorText } from '@/shared/api';
import { fileSizeParts } from '@/shared/i18n';
import { cn, MOVED_PRESS_GUARD_MS } from '@/shared/lib';
import { Button, Progress } from '@/shared/ui';
import type { ComposerUpload } from '../model/file-uploads';
import { canRetry, type UploadFailure } from '../model/upload-errors';

interface ComposerAttachmentsProps {
  uploads: ComposerUpload[];
  onRemove: (localId: string) => void;
  /** Uploads a failed file again (UL-272); offered only where a retry can help. */
  onRetry?: (localId: string) => void;
  /** Uploads every failed file again (UL-867); offered when a retry can help two or more. */
  onRetryAll?: () => void;
  /**
   * Below `desktop-s` the files scroll in a box of limited height, so that they do not push Send
   * off the screen, and a line under them, always in view, names the failed ones (UL-855). On a
   * wide screen the list is limited too, by the height of the window.
   */
  compact?: boolean;
}

const MINUTE_MS = 60_000;

/**
 * Whole seconds until `at`; 0 when it is past or unset. Counts down once a second in the last
 * minute and every ten seconds before it, where only minutes are shown.
 */
function useSecondsUntil(at: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const left = at - current;
      if (left <= 0) return;
      timer = setTimeout(tick, left > MINUTE_MS ? Math.min(10_000, left - MINUTE_MS) : 1000);
    };
    // Right away: `at` may be a later wait than the one counted so far.
    timer = setTimeout(tick, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [at]);
  return at === undefined ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
}

/** The wait of a rate limit: minutes, rounded up, over a minute; seconds under it. */
function useWaitText(): (seconds: number) => string {
  const t = useTranslations('chat.composer.uploadErrors');
  return (seconds) => {
    if (seconds <= 0) return t('rateLimitedOver');
    return seconds > 60
      ? t('rateLimitedMinutes', { minutes: Math.ceil(seconds / 60) })
      : t('rateLimited', { seconds });
  };
}

/** Why a file failed, and the seconds a rate limit still asks to wait. */
function useFailureText(failure: UploadFailure): { text: string; seconds: number } {
  const t = useTranslations('chat.composer');
  const waitText = useWaitText();
  const errorText = useApiErrorText();
  const seconds = useSecondsUntil(failure.retryAt);

  switch (failure.reason) {
    case 'network':
      return { text: t('uploadErrors.network'), seconds };
    case 'expired':
      return { text: t('uploadErrors.expired'), seconds };
    case 'rate_limited':
      return { text: waitText(seconds), seconds };
    default:
      return {
        text:
          failure.code === undefined
            ? t('uploadErrors.failed')
            : errorText({ code: failure.code, params: failure.params }, 'request.failed'),
        seconds,
      };
  }
}

/**
 * Why a file failed (UL-272). The text sits in a `role="alert"` element that appears with the
 * error, so a screen reader announces it. In the composer of a narrow screen it is one line, like
 * the progress bar that takes its place: the whole text is in the line under the list.
 */
function UploadFailureReason({ failure, compact }: { failure: UploadFailure; compact: boolean }) {
  const { text } = useFailureText(failure);

  return (
    <>
      <AlertCircle className="size-4 shrink-0 text-danger" aria-hidden />
      <span
        role="alert"
        className={cn('min-w-0 flex-1 text-danger', compact && 'max-desktop-s:truncate')}
      >
        {text}
      </span>
    </>
  );
}

/** "Retry" of one file; a rate limit enables it when the wait is over. */
function RetryButton({
  name,
  failure,
  onClick,
  className,
}: {
  name: string;
  failure: UploadFailure;
  onClick: (event: MouseEvent) => void;
  className?: string;
}) {
  const t = useTranslations('chat.composer');
  const seconds = useSecondsUntil(failure.retryAt);

  return (
    <Button
      type="button"
      size="s"
      variant="secondary"
      // Only the icon on a narrow screen, or no room is left for the name of the file.
      className={cn('max-desktop-s:size-9 max-desktop-s:px-0', className)}
      disabled={seconds > 0}
      aria-label={t('retryUpload', { name })}
      onClick={onClick}
    >
      <RotateCw aria-hidden />
      <span className="max-desktop-s:hidden">{t('retry')}</span>
    </Button>
  );
}

/**
 * "Retry all" (UL-867), above the list, or next to the line of failed files under it on a narrow
 * screen, where the button itself names the wait: the texts around it are cut there. Waits only
 * while a rate limit holds every file; `retryAt` is the first to be free.
 */
function RetryAll({
  retryAt,
  onClick,
  compact,
}: {
  retryAt: number | undefined;
  onClick: (event: MouseEvent) => void;
  compact: boolean;
}) {
  const t = useTranslations('chat.composer');
  const waitText = useWaitText();
  const seconds = useSecondsUntil(retryAt);
  const shortWait =
    !compact || seconds <= 0
      ? null
      : seconds > 60
        ? t('retryAllInMinutes', { minutes: Math.ceil(seconds / 60) })
        : t('retryAllInSeconds', { seconds });

  return (
    <>
      {seconds > 0 ? (
        <span
          className={cn('min-w-0 text-caption text-fg-muted', compact && 'max-desktop-s:hidden')}
        >
          {waitText(seconds)}
        </span>
      ) : null}
      <Button
        type="button"
        size="s"
        variant="secondary"
        // On a low screen no higher than the line next to it, or the list would lose its place.
        className={cn(
          'ml-auto',
          compact && 'max-desktop-s:px-2.5 phone-short:-my-1 phone-short:h-7',
        )}
        disabled={seconds > 0}
        // The short text of a narrow screen does not say what the button does.
        aria-label={shortWait === null ? undefined : `${t('retryAll')}. ${shortWait}`}
        onClick={onClick}
      >
        <RotateCw aria-hidden />
        {shortWait === null ? (
          t('retryAll')
        ) : (
          <>
            <span className="max-desktop-s:hidden">{t('retryAll')}</span>
            <span className="desktop-s:hidden">{shortWait}</span>
          </>
        )}
      </Button>
    </>
  );
}

function FailureText({ failure }: { failure: UploadFailure }) {
  return <span>{useFailureText(failure).text} </span>;
}

/**
 * Why Send waits, under the scrolling list of a narrow screen, where the rows themselves may be
 * out of sight (UL-855, UL-867): the failed files and why, each reason once, or that files are
 * still uploading. It takes its height from the list, so the composer does not grow. The line
 * keeps its place when there is nothing to say, and is one line high under a single file, whose row
 * is in view with the reason: so no row moves when an upload ends. Hidden from screen
 * readers, which hear the alert of each row and the composer's own status.
 */
function SendWaitsLine({
  uploads,
  besideRetryAll,
}: {
  uploads: ComposerUpload[];
  /** Less room: the count and the names come first, the reasons, also in the rows, may go. */
  besideRetryAll: boolean;
}) {
  const t = useTranslations('chat.composer');
  const failed = uploads.filter((upload) => upload.status === 'error');
  if (failed.length === 0) {
    const uploading = uploads.some((upload) => upload.status === 'uploading');
    return (
      <p
        aria-hidden
        data-testid="uploading-files"
        className={cn(
          'min-w-0 flex-1 truncate text-caption text-fg-muted desktop-s:hidden',
          !uploading && 'invisible',
        )}
      >
        {t('sendWaitsForUploads')}
      </p>
    );
  }
  const reasons = new Map<string, UploadFailure>();
  for (const { failure } of failed) {
    const key = failure.code ?? failure.reason;
    const kept = reasons.get(key);
    // Of several rate limits the longest wait: "you can retry now" has to be true for each file.
    if (!kept || (failure.retryAt ?? 0) > (kept.retryAt ?? 0)) reasons.set(key, failure);
  }

  return (
    <div
      aria-hidden
      data-testid="failed-files"
      className="flex min-w-0 flex-1 items-start gap-2 text-caption text-danger desktop-s:hidden"
    >
      <AlertCircle className="size-4 shrink-0" />
      <div className="min-w-0 flex-1 phone-short:flex phone-short:gap-2">
        <p
          className={cn(
            'min-w-0',
            besideRetryAll
              ? 'line-clamp-2 break-words max-[360px]:line-clamp-3 phone-short:line-clamp-1'
              : 'truncate',
          )}
        >
          {t(besideRetryAll ? 'filesNotUploaded' : 'filesFailed', {
            failed: failed.length,
            total: uploads.length,
            names: failed.map((upload) => upload.name).join(', '),
          })}
        </p>
        <p
          className={cn(
            'phone-short:line-clamp-1 phone-short:max-w-3/5 phone-short:shrink-0',
            besideRetryAll
              ? 'line-clamp-1 max-[360px]:hidden phone-short:hidden'
              : uploads.length === 1
                ? 'hidden'
                : 'line-clamp-2',
          )}
        >
          {/* The wait of a rate limit first: the end of the line may be cut. */}
          {[...reasons]
            .toSorted(([, a], [, b]) => (b.retryAt ?? 0) - (a.retryAt ?? 0))
            .map(([key, failure]) => (
              <FailureText key={key} failure={failure} />
            ))}
        </p>
      </div>
    </div>
  );
}

/** The files attached in the composer, under the input: name, size and upload state (UL-261). */
export function ComposerAttachments({
  uploads,
  onRemove,
  onRetry,
  onRetryAll,
  compact = false,
}: ComposerAttachmentsProps) {
  const t = useTranslations('chat.composer');
  const format = useFormatter();
  // "Retry" goes away when pressed and a row may get lower: the second tap of a double one must
  // not land on a "Remove" (UL-863).
  const retriedAtRef = useRef(-Infinity);
  // Where and when the pointer went down: a click itself comes with the release.
  const pressRef = useRef<{ target: Node; at: number } | null>(null);
  if (uploads.length === 0) return null;

  /** The time of the press behind a pointer's click; null for the keyboard, which never waits. */
  const pressTime = (event: MouseEvent): number | null => {
    const press = pressRef.current;
    pressRef.current = null;
    if (event.detail === 0) return null;
    // Without a press on this button (a finger beside it, a screen reader): the click's own time.
    return press && event.currentTarget.contains(press.target) ? press.at : event.timeStamp;
  };
  const retryPressed = (event: MouseEvent, retry: () => void) => {
    retriedAtRef.current = pressTime(event) ?? retriedAtRef.current;
    retry();
  };
  const removePressed = (event: MouseEvent, localId: string) => {
    const at = pressTime(event);
    if (at !== null && at - retriedAtRef.current < MOVED_PRESS_GUARD_MS) return;
    onRemove(localId);
  };
  const retryable = uploads.flatMap((upload) =>
    upload.status === 'error' && canRetry(upload.failure) ? [upload.failure.retryAt ?? 0] : [],
  );
  const showRetryAll = onRetryAll !== undefined && retryable.length > 1;

  return (
    <div
      className={cn('flex flex-col', compact && 'max-desktop-s:max-h-32 phone-short:max-h-16')}
      onPointerDownCapture={(event) => {
        pressRef.current = { target: event.target as Node, at: event.timeStamp };
      }}
      onPointerCancelCapture={() => {
        pressRef.current = null;
      }}
    >
      {compact || showRetryAll ? (
        <div
          className={cn(
            'flex shrink-0 items-center gap-2 px-3 empty:hidden',
            showRetryAll ? 'pb-1' : 'desktop-s:hidden',
            compact && 'max-desktop-s:order-last max-desktop-s:py-0.5',
          )}
        >
          {compact ? <SendWaitsLine uploads={uploads} besideRetryAll={showRetryAll} /> : null}
          {showRetryAll ? (
            <RetryAll
              retryAt={Math.min(...retryable)}
              compact={compact}
              onClick={(event) => {
                retryPressed(event, onRetryAll);
              }}
            />
          ) : null}
        </div>
      ) : null}
      <ul
        aria-label={t('attachments')}
        className={cn(
          'flex flex-col gap-1 px-3 pb-2',
          // Ten files must not push Send and the reason it waits off a wide screen either.
          compact &&
            'overflow-y-auto max-desktop-s:min-h-0 desktop-s:max-h-[30vh] phone-short:pb-1',
        )}
      >
        {uploads.map((upload) => (
          <li
            key={upload.localId}
            className={cn(
              'flex flex-col gap-1 rounded-md border px-2 py-1.5 text-body-s',
              upload.status === 'error' ? 'border-danger' : 'border-line',
              // One line on a low screen: a higher row hides its Remove at the end of the scroll.
              compact && 'phone-short:flex-row phone-short:items-center phone-short:gap-2',
            )}
          >
            {/* "Remove" is the last control of the row in every state and layout, so nothing
                takes its place and it takes nobody's (UL-863). */}
            <div className={cn('flex items-center gap-2', compact && 'phone-short:contents')}>
              <FileText className="size-4 shrink-0 text-fg-muted" aria-hidden />
              <span className="min-w-0 truncate text-fg-primary">{upload.name}</span>
              <span className="shrink-0 text-caption text-fg-muted">
                {format.number(...fileSizeParts(upload.size))}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-1 text-caption" role="status">
                {upload.status === 'uploading' ? (
                  <>
                    <LoaderCircle className="size-4 animate-spin text-fg-muted" aria-hidden />
                    <span className="text-fg-muted tabular-nums">
                      {t('uploadingPercent', { percent: upload.progress })}
                    </span>
                  </>
                ) : null}
                {upload.status === 'ready' ? (
                  <>
                    <Check className="size-4 text-fg-muted" aria-hidden />
                    <span className="text-fg-muted">{t('uploaded')}</span>
                  </>
                ) : null}
              </span>
              {upload.status === 'error' && onRetry && canRetry(upload.failure) ? (
                <RetryButton
                  name={upload.name}
                  failure={upload.failure}
                  className={cn(compact && 'phone-short:order-2')}
                  onClick={(event) => {
                    retryPressed(event, () => {
                      onRetry(upload.localId);
                    });
                  }}
                />
              ) : null}
              <Button
                type="button"
                size="icon"
                variant="secondary"
                className={cn(compact && 'phone-short:order-2')}
                aria-label={t('removeFile', { name: upload.name })}
                onClick={(event) => {
                  removePressed(event, upload.localId);
                }}
              >
                <X />
              </Button>
            </div>
            {/* One height for the reason and the bar: "Retry" moves nothing above it (UL-863). */}
            {upload.status === 'error' ? (
              <div
                className={cn(
                  'flex min-h-5 items-center gap-2 text-caption',
                  compact && 'phone-short:order-1 phone-short:max-w-1/2 phone-short:min-w-0',
                )}
              >
                <UploadFailureReason failure={upload.failure} compact={compact} />
              </div>
            ) : null}
            {upload.status === 'uploading' ? (
              <div
                className={cn(
                  'flex min-h-5 items-center',
                  compact && 'phone-short:order-1 phone-short:w-12 phone-short:shrink-0',
                )}
              >
                <Progress
                  value={upload.progress}
                  aria-label={t('uploadProgress', { name: upload.name })}
                  className="h-1"
                />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
