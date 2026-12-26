import { describe, expect, it } from 'vitest';
import { ApiError, RequestTimeoutError, SessionRefreshError } from '@/shared/api';
import { doubtAfter, outcomeOf, pairOf } from './forward-attempts';

const answer = (status: number, code?: string) =>
  new ApiError(status, code ? { code, message: code } : undefined);

describe('what a failed forward tells about its copy (UL-1036)', () => {
  it.each([
    ['a network failure', new TypeError('Failed to fetch'), 'lost'],
    ['a time limit', new RequestTimeoutError(), 'lost'],
    ['an answer that cannot be read', new SyntaxError('Unexpected token'), 'lost'],
    ['408', answer(408), 'lost'],
    ['500', answer(500), 'lost'],
    ['503', answer(503), 'lost'],
    ['no new token', new SessionRefreshError(), 'refused'],
    ['400', answer(400, 'validation.failed'), 'refused'],
    ['401', answer(401), 'refused'],
    ['429', answer(429, 'rate_limit.exceeded'), 'refused'],
    ['404 channel', answer(404, 'channel.not_found'), 'refused'],
    ['403 without a code', answer(403), 'refused'],
    ['404 message', answer(404, 'message.not_found'), 'noCopy'],
    ['403 send', answer(403, 'message.send_forbidden'), 'noCopy'],
    ['403 forward', answer(403, 'message.forward_forbidden'), 'noCopy'],
    ['409', answer(409, 'message.client_msg_id_reused'), 'noCopy'],
  ])('%s', (_name, failure, outcome) => {
    expect(outcomeOf(failure)).toBe(outcome);
  });

  it('takes a target in any case and a note without its outer space as one pair', () => {
    expect(pairOf('AB', '\uFEFF Note\n')).toBe(pairOf('ab', 'Note'));
    expect(pairOf('ab', 'note')).not.toBe(pairOf('ab', 'Note'));
  });

  it('adds, keeps and ends the doubt of one pair', () => {
    const lost = doubtAfter(new Set(['b']), 'a', 'lost');
    expect([...lost]).toEqual(['b', 'a']);
    expect([...doubtAfter(lost, 'a', 'refused')]).toEqual(['b', 'a']);
    expect([...doubtAfter(lost, 'a', 'noCopy')]).toEqual(['b']);
  });
});
