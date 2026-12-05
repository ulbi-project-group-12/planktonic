'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { getApiErrorCode, useApiErrorText } from '@/shared/api';
import { Button, Textarea, Typography } from '@/shared/ui';
import { fetchLatestMessage, useEditMessage } from '../model/messages';

interface MessageEditorProps {
  channelId: string;
  messageId: string;
  /** The message's `seq`: how the editor finds the stored version after a conflict. */
  seq: string;
  /** The current draft text. Owned by the parent so a remount of the editor keeps it. */
  text: string;
  /** The version the draft is based on: what a save sends as `version`. */
  version: number;
  onTextChange: (text: string) => void;
  /** The user chose to save over a newer stored version: the draft is now based on it. */
  onRebase: (version: number) => void;
  onSaved: () => void;
  onCancel: () => void;
}

interface LatestVersion {
  body: string;
  version: number;
}

/**
 * Inline editor for an existing message. Keeps the user's text on any error and validates length
 * before sending. After a version conflict it shows the text saved elsewhere and lets the user
 * save theirs over it: only that explicit choice moves the draft to the newer version.
 */
export function MessageEditor({
  channelId,
  messageId,
  seq,
  text,
  version,
  onTextChange,
  onRebase,
  onSaved,
  onCancel,
}: MessageEditorProps) {
  const t = useTranslations('chat.editor');
  const errorText = useApiErrorText();
  const edit = useEditMessage(channelId);
  const [touched, setTouched] = useState(false);
  // The stored version read after a conflict. Shown until the user saves over it; a background
  // refetch of the feed never changes what the draft is based on.
  const [latest, setLatest] = useState<LatestVersion | null>(null);

  const overLimit = text.length > MESSAGE_BODY_MAX_LENGTH;
  const empty = text.trim() === '';
  const canSave = !empty && !overLimit && !edit.isPending;
  const apiError = edit.isError ? getApiErrorCode(edit.error) : undefined;
  const newerVersion = latest !== null && latest.version > version ? latest : null;

  const errorMessage =
    touched && empty
      ? t('empty')
      : overLimit
        ? t('tooLong', { max: MESSAGE_BODY_MAX_LENGTH })
        : edit.isError
          ? apiError?.code === 'message.version_conflict'
            ? t('versionConflict')
            : errorText(edit.error, 'server.internal')
          : undefined;

  const handleChange = (value: string) => {
    onTextChange(value);
    setTouched(true);
    if (edit.isError) edit.reset();
  };

  const loadLatest = async () => {
    try {
      const message = await fetchLatestMessage(channelId, messageId, seq);
      setLatest(message === null ? null : { body: message.body, version: message.version });
    } catch {
      // The conflict message stays; the next save attempt tries again.
    }
  };

  const save = (baseVersion: number) => {
    setTouched(true);
    if (!canSave) return;
    edit.mutate(
      { channelId, messageId, data: { body: text, version: baseVersion } },
      {
        onSuccess: onSaved,
        onError: (error) => {
          if (getApiErrorCode(error)?.code === 'message.version_conflict') void loadLatest();
        },
      },
    );
  };

  const saveOverLatest = (target: LatestVersion) => {
    onRebase(target.version);
    save(target.version);
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <Textarea
        value={text}
        onChange={(event) => {
          handleChange(event.target.value);
        }}
        disabled={edit.isPending}
        status={errorMessage ? 'error' : 'default'}
        message={errorMessage}
        aria-label={t('label')}
        autoFocus
        rows={3}
        className="min-h-[60px] resize-none"
      />
      {newerVersion ? (
        <section
          aria-label={t('conflict.latestLabel')}
          className="flex flex-col gap-2 rounded-md border border-line bg-sunken p-2"
        >
          <Typography size="caption" color="text-muted">
            {t('conflict.latestLabel')}
          </Typography>
          <Typography className="whitespace-pre-wrap break-words">{newerVersion.body}</Typography>
          <div className="flex justify-end">
            <Button
              type="button"
              variant="secondary"
              size="s"
              onClick={() => {
                saveOverLatest(newerVersion);
              }}
              disabled={!canSave}
            >
              {t('conflict.overwrite')}
            </Button>
          </div>
        </section>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="secondary"
          size="s"
          onClick={onCancel}
          disabled={edit.isPending}
        >
          {t('cancel')}
        </Button>
        <Button
          type="button"
          size="s"
          onClick={() => {
            save(version);
          }}
          disabled={!canSave}
          loading={edit.isPending}
        >
          {t('save')}
        </Button>
      </div>
    </div>
  );
}
