'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import { Download, Paperclip, X } from 'lucide-react';
import {
  isInlineFileType,
  type MessageAttachment,
  type TaskFile,
  type TaskResponse,
} from '@app/contracts';
import {
  AttachmentIcon,
  downloadAttachment,
  downloadOriginal,
  ImageLightbox,
  MessageImage,
} from '@/entities/message';
import { taskKeys } from '@/entities/task';
import { ComposerAttachments, FileDropZone, useFileUploads } from '@/features/upload-files';
import { isApiError, useApiErrorText } from '@/shared/api';
import { fileSizeParts } from '@/shared/i18n';
import { Button, Typography, useIsConcealed } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { useTaskFiles } from '../model/use-task-files';
import { wrappingButtonClass } from './wrapping-button';

interface TaskFilesProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

/** A task file as the message attachments machinery knows it: same row, the id under `fileId`. */
function asAttachment(file: TaskFile): MessageAttachment {
  return {
    fileId: file.id,
    name: file.name,
    mime: file.mime,
    size: file.size,
    status: file.status,
    width: file.width,
    height: file.height,
  };
}

/**
 * The files block of the task card (UL-286): the same upload interface as the composer's — pick
 * or drop files, watch the progress — then the file attaches itself once uploaded. Attached
 * files list with the type icon and size, images as their previews (UL-267); a click downloads,
 * the X detaches. An image still waiting for its previews (PENDING) makes the block poll the
 * task until the worker settles it: there is no realtime event for task files.
 *
 * On a concealed card (UL-1123) the person's own uploads stay in view, and attach once it is back.
 */
export function TaskFiles({ task, workspaceSlug, projectKey }: TaskFilesProps) {
  const t = useTranslations('task.files');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const titleId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const files = task.files ?? [];
  const mutations = useTaskFiles({ workspaceSlug, projectKey, taskKey: task.key });
  const { uploads, add, remove, retry } = useFileUploads({ taskId: task.id });

  // An upload that reached READY attaches itself; the row leaves the upload list either way,
  // because the files list below is where an attached file lives. Each attach is its own
  // promise: two files finishing together must not share the mutation's single callback slot,
  // or the first row would never leave the list.
  const isWaiting = useIsConcealed();
  const attachingRef = useRef(new Set<string>());
  const attachRef = useRef(mutations.attach);
  attachRef.current = mutations.attach;
  useEffect(() => {
    if (isWaiting) return;
    for (const upload of uploads) {
      if (upload.status !== 'ready' || attachingRef.current.has(upload.localId)) continue;
      attachingRef.current.add(upload.localId);
      void attachRef
        .current(upload.file.id)
        .catch(() => undefined) // the mutation's error state toasts it; the row leaves either way
        .finally(() => {
          remove(upload.localId);
          attachingRef.current.delete(upload.localId);
        });
    }
  }, [uploads, remove, isWaiting]);

  useEffect(() => {
    if (mutations.attachError !== null) {
      toast({
        palette: 'danger',
        title: isApiError(mutations.attachError)
          ? errorText(mutations.attachError)
          : tCommon('errors.network'),
      });
    }
  }, [mutations.attachError, errorText, tCommon]);
  useEffect(() => {
    if (mutations.detachError !== null) {
      toast({
        palette: 'danger',
        title: isApiError(mutations.detachError)
          ? errorText(mutations.detachError)
          : tCommon('errors.network'),
      });
    }
  }, [mutations.detachError, errorText, tCommon]);

  // An image the worker is still settling (PENDING) has no realtime event for a task, so the
  // block polls the task until every file is settled. An interval, not a one-shot timer: the
  // effect's dependency is the boolean `hasPending`, which does not change while a file stays
  // PENDING, so a timer that fired once would never be scheduled again.
  const queryClient = useQueryClient();
  const hasPending = !isWaiting && files.some((file) => file.status === 'PENDING');
  useEffect(() => {
    if (!hasPending) return;
    const timer = setInterval(() => {
      // `cancelRefetch: false`: a tick while the previous read is still running leaves it be.
      // The default would abort it, so a server slower than the interval never got its READY in.
      void queryClient.invalidateQueries(
        { queryKey: taskKeys.detail(workspaceSlug, projectKey, task.key) },
        { cancelRefetch: false },
      );
    }, 2000);
    return () => {
      clearInterval(timer);
    };
  }, [hasPending, queryClient, workspaceSlug, projectKey, task.key]);

  // The image shown large (UL-269), like in the feed; the focus returns to its preview on close.
  const [opened, setOpened] = useState<MessageAttachment | null>(null);
  if (isWaiting && opened) setOpened(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (opened !== null) return;
    openerRef.current?.focus();
    openerRef.current = null;
  }, [opened]);

  const download = (file: TaskFile) => {
    downloadAttachment(asAttachment(file)).catch((error: unknown) => {
      toast({
        palette: 'danger',
        title: isApiError(error) ? errorText(error) : tCommon('errors.network'),
      });
    });
  };

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3">
      <FileDropZone
        onFiles={(dropped) => {
          add(dropped);
        }}
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
          <Typography as="h2" size="h5" id={titleId}>
            {t('title')}
          </Typography>
          <Button
            type="button"
            variant="secondary"
            size="s"
            className={wrappingButtonClass}
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip aria-hidden />
            {t('attach')}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            aria-label={t('attach')}
            onChange={(event) => {
              const picked = Array.from(event.target.files ?? []);
              if (picked.length > 0) add(picked);
              event.target.value = '';
            }}
          />
        </div>

        <div className="visible empty:hidden">
          <ComposerAttachments uploads={uploads} onRemove={remove} onRetry={retry} />
        </div>

        {files.length === 0 && uploads.length === 0 ? (
          <Typography size="body-s" color="text-secondary">
            {t('empty')}
          </Typography>
        ) : (
          <ul className="flex flex-col gap-1">
            {files.map((file) =>
              isInlineFileType(file.mime) ? (
                <li key={file.id} className="group relative w-fit max-w-full">
                  <MessageImage
                    attachment={asAttachment(file)}
                    onOpen={(preview) => {
                      openerRef.current = preview;
                      setOpened(asAttachment(file));
                    }}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon"
                    aria-label={t('detach', { name: file.name })}
                    className="absolute end-1 top-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                    onClick={() => {
                      mutations.detach(file.id);
                    }}
                  >
                    <X />
                  </Button>
                </li>
              ) : (
                <li key={file.id} className="group @container flex max-w-sm items-center gap-1">
                  <button
                    type="button"
                    aria-label={t('download', { name: file.name })}
                    onClick={() => {
                      download(file);
                    }}
                    className="group flex min-w-0 flex-1 items-center gap-2 @max-[12rem]:flex-wrap rounded-md border border-line bg-surface px-2.5 py-2 text-left hover:bg-sunken focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
                  >
                    <AttachmentIcon mime={file.mime} />
                    {/* A line of its own where the size would leave no room for it (UL-1104). */}
                    <span className="min-w-0 flex-1 truncate text-body-s text-fg-primary @max-[12rem]:basis-full">
                      {file.name}
                    </span>
                    <span className="shrink-0 text-caption text-fg-muted">
                      {format.number(...fileSizeParts(file.size))}
                    </span>
                    <Download
                      className="size-4 shrink-0 text-fg-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 @max-[12rem]:hidden"
                      aria-hidden
                    />
                  </button>
                  <Button
                    type="button"
                    variant="subtle"
                    size="icon"
                    aria-label={t('detach', { name: file.name })}
                    onClick={() => {
                      mutations.detach(file.id);
                    }}
                  >
                    <X />
                  </Button>
                </li>
              ),
            )}
          </ul>
        )}

        <ImageLightbox
          attachment={opened}
          onClose={() => {
            setOpened(null);
          }}
          onDownload={(attachment) => {
            downloadOriginal(attachment.fileId).catch(() => undefined);
          }}
        />
      </FileDropZone>
    </section>
  );
}
