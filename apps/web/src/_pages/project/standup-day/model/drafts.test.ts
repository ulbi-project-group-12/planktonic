import { expect, it } from 'vitest';
import { sessionStore } from '@/shared/api';
import {
  finishSend,
  getAnswerDraft,
  getSentAnswer,
  isSending,
  setAnswerDraft,
  startSending,
} from './drafts';

it('forgets the drafts, the sent answers and the sends on their way when the session ends', () => {
  sessionStore.setState({ accessToken: 'a' });
  finishSend('run', { run: {} as never, answer: {} as never }, undefined);
  setAnswerDraft('run', { texts: { q: 'mine' }, base: null });
  startSending('run');

  sessionStore.setState({ accessToken: undefined });

  expect(getAnswerDraft('run')).toBeUndefined();
  expect(getSentAnswer('run')).toBeUndefined();
  expect(isSending('run')).toBe(false);
});
