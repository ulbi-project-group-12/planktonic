'use client';

import { useTranslations } from 'next-intl';
import type { AiProviderCheckErrorCode } from '@app/contracts';
import { useApiErrorText } from '@/shared/api';
import { Typography } from '@/shared/ui';

/** What the last press of "Check connection" came to. */
export type CheckOutcome =
  /** Of the settings with this `version`. */
  { version: string; error: AiProviderCheckErrorCode | null } | { failure: string };

/** `ai.provider_timeout` → `timeout`: the key of its advice. */
const adviceKey = (code: AiProviderCheckErrorCode) =>
  code.slice('ai.provider_'.length) as
    'unauthorized' | 'unreachable' | 'model_not_found' | 'timeout' | 'refused';

/** Its place is there before the first check, and nothing to press follows it (UL-836). */
export function AiCheckResult({
  isChecking,
  outcome,
}: {
  isChecking: boolean;
  outcome: CheckOutcome | null;
}) {
  const t = useTranslations('workspace.aiModel');
  const errorText = useApiErrorText();

  let text: string | null = null;
  let advice: string | null = null;
  let color: 'text-secondary' | 'success' | 'danger' = 'text-secondary';
  if (isChecking) text = t('result.checking');
  else if (outcome && 'failure' in outcome) {
    text = outcome.failure;
    color = 'danger';
  } else if (outcome?.error === null) {
    text = t('result.works');
    color = 'success';
  } else if (outcome) {
    text = errorText({ code: outcome.error });
    advice = t(`advice.${adviceKey(outcome.error)}`);
    color = 'danger';
  }

  return (
    <div role="status" data-testid="ai-check-result" className="min-h-16 min-w-0 wrap-break-word">
      {text === null ? null : (
        <Typography as="p" size="body-s" color={color}>
          {text}
        </Typography>
      )}
      {advice === null ? null : (
        <Typography as="p" size="body-s" color="text-secondary">
          {advice}
        </Typography>
      )}
    </div>
  );
}
