'use client';

import { useTranslations } from 'next-intl';
import { Button } from '@/shared/ui';
import { useAiQuestion } from '../model/use-ai-question';
import { AiRequestView } from './ai-request-view';
import { AskAiForm } from './ask-ai-form';
import { CatchUpSend } from './catch-up';

/** The body of the AI panel: the question form, or the state of the question asked. */
export function AskAi({
  workspaceSlug,
  onOpenSource,
}: {
  workspaceSlug: string;
  /** A source of the answer was opened in this tab. */
  onOpenSource?: () => void;
}) {
  const t = useTranslations('ai.form');
  const ai = useAiQuestion(workspaceSlug);

  return (
    // One height for every state: the centred dialog would move its close button otherwise.
    <div className="flex h-[min(24rem,60dvh)] flex-col gap-3">
      <AiRequestView
        requestId={ai.requestId}
        request={ai.request}
        preview={ai.preview}
        unreachable={ai.unreachable}
        cancelling={ai.cancelling}
        cancelError={ai.cancelError}
        onCancel={ai.cancel}
        onNewQuestion={ai.startNew}
        retrying={ai.retrying}
        retryError={ai.retryError}
        wait={ai.wait}
        onRetry={ai.retry}
        onForget={ai.forget}
        onOpenSource={onOpenSource}
      />
      {ai.requestId === null && ai.catchUp ? (
        <CatchUpSend
          workspaceSlug={workspaceSlug}
          channelId={ai.catchUp.channelId}
          sending={ai.catchUp.sending}
          error={ai.catchUp.error}
          wait={ai.wait}
          onRetry={ai.catchUp.retry}
          onDismiss={ai.catchUp.dismiss}
        />
      ) : null}
      {ai.requestId === null && !ai.catchUp ? (
        <AskAiForm
          earlier={
            ai.earlierCount > 0 ? (
              // Not while a question is on its way: its answer would take the screen over.
              <Button
                type="button"
                variant="secondary"
                size="s"
                className="self-start"
                disabled={ai.sending}
                onClick={ai.returnToEarlier}
              >
                {t('earlier', { count: ai.earlierCount })}
              </Button>
            ) : null
          }
          value={ai.draft}
          onChange={ai.setDraft}
          sending={ai.sending}
          error={ai.sendError}
          wait={ai.wait}
          onSend={ai.send}
        />
      ) : null}
    </div>
  );
}
