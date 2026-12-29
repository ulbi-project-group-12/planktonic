'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { getApiErrorCode, useApiErrorText } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Button, Textarea, Typography } from '@/shared/ui';
import type { MessageEditing } from '../model/message-editing';

/**
 * An edit left on an earlier visit stands outside the list, which would give all its height to a long
 * text: it takes a third of the screen at most, less where the column is short, and its fields scroll
 * above Save and Cancel.
 */
export const leftEditClass = 'min-h-0 max-h-[max(35svh,9rem)]';
/** The margin and the padding leave room for the focus ring, which the scrolling would cut off. */
export const leftEditFieldsClass = '-m-1 min-h-0 overflow-y-auto overscroll-contain p-1';

interface MessageEditorProps {
  /** The feed's editing session; its draft is the one this editor shows. */
  editing: MessageEditing;
}

/**
 * Inline editor for an existing message. It only renders the feed's editing session, so it can
 * unmount and mount again (a virtual list, a feed error) without losing the draft or a save's
 * outcome. Checks the length before sending and keeps the user's text on any error; only Cancel drops
 * it. After a version conflict it shows the text saved elsewhere and lets the user save theirs over
 * it: only that explicit choice moves the draft to the newer version.
 */
export function MessageEditor({ editing }: MessageEditorProps) {
  const t = useTranslations('chat.editor');
  const errorText = useApiErrorText();
  const [touched, setTouched] = useState(false);
  const { draft, isSaving, saveError } = editing;
  if (!draft) return null;

  const { text, version, latest, latestStatus } = draft;
  const overLimit = editing.bodyLength > MESSAGE_BODY_MAX_LENGTH;
  const empty = text.trim() === '';
  const canSave = !empty && !overLimit && !isSaving;
  const conflict =
    saveError !== null && getApiErrorCode(saveError)?.code === 'message.version_conflict';
  const newerVersion = latest !== null && latest.version > version ? latest : null;

  const errorMessage =
    touched && empty
      ? t('empty')
      : overLimit
        ? t('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })
        : saveError !== null
          ? conflict
            ? t('versionConflict')
            : errorText(saveError, 'server.internal')
          : undefined;

  const save = (action: () => void) => {
    setTouched(true);
    if (canSave) action();
  };

  return (
    <div className={cn('flex min-w-0 flex-1 flex-col gap-2', editing.isLeft && leftEditClass)}>
      <div className={cn('flex flex-col gap-2', editing.isLeft && leftEditFieldsClass)}>
        <Textarea
          value={text}
          onChange={(event) => {
            setTouched(true);
            editing.setText(event.target.value);
          }}
          disabled={isSaving}
          status={errorMessage ? 'error' : 'default'}
          message={errorMessage}
          aria-label={t('label')}
          // One left on an earlier visit must not take what is typed for the composer.
          autoFocus={!editing.isLeft}
          rows={3}
          className="min-h-[60px] resize-none"
        />
        {newerVersion || latestStatus === 'error' ? (
          <section
            aria-label={t('conflict.latestLabel')}
            className="flex flex-col gap-2 rounded-md border border-line bg-sunken p-2"
          >
            {/* The buttons before the text: a long one would push them out of sight. */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Typography size="caption" color="text-muted">
                {t('conflict.latestLabel')}
              </Typography>
              <div className="flex gap-2">
                {latestStatus === 'error' ? (
                  <Button type="button" variant="secondary" size="s" onClick={editing.retryLatest}>
                    {t('conflict.retryLatest')}
                  </Button>
                ) : null}
                {newerVersion ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="s"
                    onClick={() => {
                      save(editing.saveOverLatest);
                    }}
                    disabled={!canSave}
                  >
                    {t('conflict.overwrite')}
                  </Button>
                ) : null}
              </div>
            </div>
            {latestStatus === 'error' ? (
              <Typography size="caption" color="danger">
                {t('conflict.latestFailed')}
              </Typography>
            ) : null}
            {newerVersion ? (
              <Typography className="whitespace-pre-wrap break-words">
                {newerVersion.body}
              </Typography>
            ) : null}
          </section>
        ) : null}
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        <Button
          type="button"
          variant="secondary"
          size="s"
          onClick={editing.close}
          disabled={isSaving}
        >
          {t('cancel')}
        </Button>
        <Button
          type="button"
          size="s"
          onClick={() => {
            save(editing.save);
          }}
          disabled={!canSave}
          loading={isSaving}
        >
          {t('save')}
        </Button>
      </div>
    </div>
  );
}
