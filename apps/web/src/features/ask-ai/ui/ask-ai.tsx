'use client';

import { useTranslations } from 'next-intl';
import { useAiQuestion } from '../model/use-ai-question';
import { AiRequestView } from './ai-request-view';
import { AskAiForm } from './ask-ai-form';

/** The body of the AI panel: the question form, or the state of the question asked. */
export function AskAi({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('ai.form');
  const ai = useAiQuestion(workspaceSlug);

  return (
    <div className="flex flex-col gap-3">
      <AiRequestView
        requestId={ai.requestId}
        request={ai.request}
        unreachable={ai.unreachable}
        cancelling={ai.cancelling}
        cancelError={ai.cancelError}
        onCancel={ai.cancel}
        onNewQuestion={ai.startNew}
      />
      {ai.requestId === null ? (
        <>
          <p>{t('hint')}</p>
          <AskAiForm
            value={ai.draft}
            onChange={ai.setDraft}
            sending={ai.sending}
            error={ai.sendError}
            retryAt={ai.retryAt}
            onSend={ai.send}
          />
        </>
      ) : null}
    </div>
  );
}
