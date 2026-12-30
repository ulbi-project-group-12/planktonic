import { describe, expect, it } from 'vitest';
import { catchupAfterSeq, catchupParams } from './ai-request-params.js';

describe('the position of a catch-up (UL-405)', () => {
  it.each(['0', '120', '9223372036854775807'])('reads %s back as it was stored', (afterSeq) => {
    expect(catchupAfterSeq({ kind: 'CATCHUP', params: catchupParams(afterSeq) })).toBe(afterSeq);
  });

  it.each([
    ['an api from before the column', null],
    ['another shape', { from: '120' }],
    ['a number', { afterSeq: 120 }],
    ['no number', { afterSeq: '1e3' }],
    ['more than a bigint', { afterSeq: '9223372036854775808' }],
    ['a list', ['120']],
  ])('is none for %s', (_name, params) => {
    expect(catchupAfterSeq({ kind: 'CATCHUP', params })).toBeNull();
  });

  it('is none for another kind', () => {
    expect(catchupAfterSeq({ kind: 'WEEKLY', params: catchupParams('120') })).toBeNull();
  });
});
