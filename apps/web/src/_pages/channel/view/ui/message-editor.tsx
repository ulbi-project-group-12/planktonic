'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { getApiErrorCode, useApiErrorText } from '@/shared/api';
import { Button, Textarea, Typography } from '@/shared/ui';
import type { MessageEditing } from '../model/message-editing';

interface MessageEditorProps {
  /** The feed's editing session; its draft is the one this editor shows. */
  editing: MessageEditing;
}

/**
 * Inline editor for an existing message. It only renders the feed's editing session, so it can
 * unmount and mount again (a virtual list, a feed error) without losing the draft or a save's
 * outcome. Keeps the user's text on any error; Cancel and Escape drop it, and validates length before sending. After a version
 * conflict it shows the text saved elsewhere and lets the user save theirs over it: only that
 * explicit choice moves the draft to the newer version.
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
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <Textarea
        value={text}
        onChange={(event) => {
          setTouched(true);
          editing.setText(event.target.value);
        }}
        onKeyDown={(event) => {
          // Not the Escape that ends an input method's composition.
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          editing.close();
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
          <Typography size="caption" color="text-muted">
            {t('conflict.latestLabel')}
          </Typography>
          {newerVersion ? (
            <Typography className="whitespace-pre-wrap break-words">{newerVersion.body}</Typography>
          ) : null}
          {latestStatus === 'error' ? (
            <Typography size="caption" color="danger">
              {t('conflict.latestFailed')}
            </Typography>
          ) : null}
          <div className="flex justify-end gap-2">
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
        </section>
      ) : null}
      <div className="flex justify-end gap-2">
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
