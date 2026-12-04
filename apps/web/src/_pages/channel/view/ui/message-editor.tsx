'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { getApiErrorCode, useApiErrorText } from '@/shared/api';
import { Button, Textarea } from '@/shared/ui';
import { useEditMessage } from '../model/messages';

interface MessageEditorProps {
  channelId: string;
  messageId: string;
  body: string;
  version: number;
  onSaved: () => void;
  onCancel: () => void;
}

/**
 * Inline editor for an existing message. Keeps the user's text on any error, shows a localized
 * explanation for a version conflict, and validates length before sending.
 */
export function MessageEditor({
  channelId,
  messageId,
  body,
  version,
  onSaved,
  onCancel,
}: MessageEditorProps) {
  const t = useTranslations('chat.editor');
  const errorText = useApiErrorText();
  const edit = useEditMessage(channelId);
  const [text, setText] = useState(body);
  const [baseVersion] = useState(version);
  const [touched, setTouched] = useState(false);

  const overLimit = text.length > MESSAGE_BODY_MAX_LENGTH;
  const empty = text.trim() === '';
  const canSave = !empty && !overLimit && !edit.isPending;
  const apiError = edit.isError ? getApiErrorCode(edit.error) : undefined;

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
    setText(value);
    setTouched(true);
    if (edit.isError) edit.reset();
  };

  const handleSave = () => {
    setTouched(true);
    if (!canSave) return;
    edit.mutate(
      { channelId, messageId, data: { body: text, version: baseVersion } },
      { onSuccess: onSaved },
    );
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
          onClick={handleSave}
          disabled={!canSave}
          loading={edit.isPending}
        >
          {t('save')}
        </Button>
      </div>
    </div>
  );
}
