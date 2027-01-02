'use client';

import { type MouseEvent, useRef } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { AlertCircle, Check, FileText, LoaderCircle, RotateCw, X } from 'lucide-react';
import { useApiErrorText } from '@/shared/api';
import { fileSizeParts } from '@/shared/i18n';
import {
  cn,
  MOVED_PRESS_GUARD_MS,
  type RateLimitWait,
  remainingWaitMs,
  useSecondsLeft,
} from '@/shared/lib';
import { Button, Progress } from '@/shared/ui';
import type { ComposerUpload } from '../model/file-uploads';
import { canRetry, type UploadFailure } from '../model/upload-errors';

interface ComposerAttachmentsProps {
  uploads: ComposerUpload[];
  onRemove: (localId: string) => void;
  /** Uploads a failed file again (UL-272); offered only where a retry can help. */
  onRetry?: (localId: string) => void;
  /**
   * Uploads every failed file again (UL-867), from the line under the list of a narrow screen. A
   * wide one has no such line: the composer shows `RetryAllUploads` itself.
   */
  onRetryAll?: () => void;
  /**
   * Below `desktop-s` the files scroll in a box of limited height, so that they do not push Send
   * off the screen, and a line under them, always in view, names the failed ones (UL-855). On a
   * wide screen the list is limited too, by the height of the window.
   */
  compact?: boolean;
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
  const seconds = useSecondsLeft(failure.wait ?? null);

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
  const { text, seconds } = useFailureText(failure);
  const waitText = useWaitText();
  // The alert would read out every second of a count: it is told the starting number.
  const start =
    seconds > 0 && failure.wait ? waitText(Math.ceil(failure.wait.ms / 1000)) : undefined;

  return (
    <>
      <AlertCircle className="size-4 shrink-0 text-danger" aria-hidden />
      <span
        role="alert"
        className={cn('min-w-0 flex-1 text-danger', compact && 'max-desktop-s:truncate')}
      >
        {start === undefined ? (
          text
        ) : (
          <>
            <span aria-hidden>{text}</span>
            <span className="sr-only">{start}</span>
          </>
        )}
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
  const seconds = useSecondsLeft(failure.wait ?? null);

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

/** Of the files a retry can help: the wait of each, none for at once. */
function retryWaits(uploads: ComposerUpload[]): (RateLimitWait | undefined)[] {
  return uploads.flatMap((upload) =>
    upload.status === 'error' && canRetry(upload.failure) ? [upload.failure.wait] : [],
  );
}

/** How long a file still waits; 0 when it does not. */
function waitLeft(wait: RateLimitWait | undefined): number {
  return wait === undefined ? 0 : remainingWaitMs(wait);
}

/** The wait that ends first, where every file has one. */
function soonest(waits: (RateLimitWait | undefined)[]): RateLimitWait | null {
  if (waits.some((wait) => wait === undefined)) return null;
  return waits.toSorted((a, b) => waitLeft(a) - waitLeft(b))[0] ?? null;
}

/**
 * "Retry all" (UL-867), offered when a retry can help two or more files: next to the reason why
 * Send waits, so that it takes no line of its own. The button itself names the wait, as the texts
 * around it may be cut. Waits only while a rate limit holds every file, until the first is free.
 */
export function RetryAllUploads({
  uploads,
  onClick,
  className,
}: {
  uploads: ComposerUpload[];
  onClick: (event: MouseEvent) => void;
  className?: string;
}) {
  const t = useTranslations('chat.composer');
  const waits = retryWaits(uploads);
  const seconds = useSecondsLeft(waits.length > 1 ? soonest(waits) : null);
  if (waits.length < 2) return null;
  const wait =
    seconds > 60
      ? t('retryAllInMinutes', { minutes: Math.ceil(seconds / 60) })
      : t('retryAllInSeconds', { seconds });

  return (
    <Button
      type="button"
      size="s"
      variant="secondary"
      className={cn('shrink-0', className)}
      disabled={seconds > 0}
      // The wait alone does not say what the button does.
      aria-label={seconds > 0 ? `${t('retryAll')}. ${wait}` : undefined}
      onClick={onClick}
    >
      <RotateCw aria-hidden />
      {seconds > 0 ? wait : t('retryAll')}
    </Button>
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
    if (!kept || (failure.wait?.wallEnd ?? 0) > (kept.wait?.wallEnd ?? 0)) {
      reasons.set(key, failure);
    }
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
            .toSorted(([, a], [, b]) => (b.wait?.wallEnd ?? 0) - (a.wait?.wallEnd ?? 0))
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
  // When "Retry" last changed the rows: it goes away, and the line under the list gets lower, so
  // the second tap of a double one must not land on a "Remove" (UL-863).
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
    // The time of the change, not of the press: a held "Retry" changes the rows on its release.
    if (pressTime(event) !== null) retriedAtRef.current = performance.now();
    retry();
  };
  const removePressed = (event: MouseEvent, localId: string) => {
    const at = pressTime(event);
    if (at !== null && at - retriedAtRef.current < MOVED_PRESS_GUARD_MS) return;
    onRemove(localId);
  };
  const showRetryAll = onRetryAll !== undefined && retryWaits(uploads).length > 1;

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
      {compact ? (
        <div className="order-last flex shrink-0 items-center gap-2 px-3 py-0.5 desktop-s:hidden">
          <SendWaitsLine uploads={uploads} besideRetryAll={showRetryAll} />
          {showRetryAll ? (
            <RetryAllUploads
              uploads={uploads}
              // On a low screen no higher than the line next to it, or the list loses its place.
              className="px-2.5 phone-short:-my-1 phone-short:h-7"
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
              compact
                ? 'phone-short:flex-row phone-short:items-center phone-short:gap-2'
                : '@container',
            )}
          >
            {/* "Remove" is the last control of the row in every state and layout, so nothing
                takes its place and it takes nobody's (UL-863). */}
            <div
              className={cn(
                'flex items-center gap-2',
                // A row too narrow for one line (large text, UL-1104): the name, the size and the
                // buttons stand under each other. "Retry" joins "Remove", so neither line moves.
                compact ? 'phone-short:contents' : '@max-[12rem]:flex-wrap',
              )}
            >
              <FileText className="size-4 shrink-0 text-fg-muted" aria-hidden />
              <span className="min-w-0 truncate text-fg-primary">{upload.name}</span>
              <span
                className={cn(
                  'mr-auto shrink-0 text-caption text-fg-muted',
                  !compact && '@max-[12rem]:basis-full',
                )}
              >
                {format.number(...fileSizeParts(upload.size))}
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
                className={cn(compact ? 'phone-short:order-2' : '@max-[12rem]:ml-auto')}
                aria-label={t('removeFile', { name: upload.name })}
                onClick={(event) => {
                  removePressed(event, upload.localId);
                }}
              >
                <X />
              </Button>
            </div>
            {/* One line in every state, so a row keeps its height: neither "Retry" nor the end of
                an upload moves a button (UL-863, UL-836). */}
            <div
              className={cn(
                'flex min-h-5 items-center gap-2 text-caption',
                compact && 'phone-short:order-1',
                compact &&
                  (upload.status === 'error'
                    ? 'phone-short:max-w-1/2 phone-short:min-w-0'
                    : 'phone-short:shrink-0'),
              )}
            >
              {/* Always there, or a screen reader does not hear its text change. */}
              <span
                className="flex shrink-0 items-center gap-1 text-fg-muted empty:absolute"
                role="status"
              >
                {upload.status === 'uploading' ? (
                  <>
                    <LoaderCircle className="size-4 animate-spin" aria-hidden />
                    <span className="tabular-nums">
                      {t('uploadingPercent', { percent: upload.progress })}
                    </span>
                  </>
                ) : null}
                {upload.status === 'ready' ? (
                  <>
                    <Check className="size-4" aria-hidden />
                    <span>{t('uploaded')}</span>
                  </>
                ) : null}
              </span>
              {upload.status === 'error' ? (
                <UploadFailureReason failure={upload.failure} compact={compact} />
              ) : null}
              {upload.status === 'uploading' ? (
                <Progress
                  value={upload.progress}
                  aria-label={t('uploadProgress', { name: upload.name })}
                  className={cn(
                    'h-1 min-w-0 flex-1',
                    compact && 'phone-short:w-12 phone-short:flex-none',
                  )}
                />
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
