import { DECISION_BODY_MAX_LENGTH, DECISION_TITLE_MAX_LENGTH } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { decisionDraftFromMessage } from './draft';

describe('decisionDraftFromMessage', () => {
  it('takes the first line with words as a plain-text title and keeps the body', () => {
    expect(decisionDraftFromMessage('\n**Use PostgreSQL**\nbecause of JSONB')).toEqual({
      title: 'Use PostgreSQL',
      body: '**Use PostgreSQL**\nbecause of JSONB',
    });
  });

  it('cuts both fields to the contract limits', () => {
    const draft = decisionDraftFromMessage(`${'t'.repeat(500)}\n${'b'.repeat(5_000)}`);
    expect(draft.title).toHaveLength(DECISION_TITLE_MAX_LENGTH);
    expect(draft.body).toHaveLength(DECISION_BODY_MAX_LENGTH);
  });
});
