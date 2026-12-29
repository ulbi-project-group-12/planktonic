import { describe, expect, it } from 'vitest';
import { ApiError } from '@/shared/api';
import { earlierGroupId, isSamePeople } from './group-attempts';

describe('isSamePeople', () => {
  it.each([
    [['a', 'b'], ['b', 'a'], true],
    [['a', 'b'], ['a', 'c'], false],
    [['a', 'b'], ['a', 'b', 'c'], false],
    [['a', 'b', 'c'], ['a', 'b'], false],
  ])('compares %j with %j as sets', (one, other, isSame) => {
    expect(isSamePeople(one, other)).toBe(isSame);
  });
});

describe('earlierGroupId', () => {
  const channelId = '0193a4f2-7c1d-7b3e-8f00-000000000100';
  const body = {
    statusCode: 409,
    code: 'channel.client_request_id_reused',
    message: 'Used',
    error: 'Conflict',
    channelId,
  };

  it('reads the group out of the refusal, if it names one', () => {
    expect(earlierGroupId(new ApiError(409, body))).toBe(channelId);
    expect(earlierGroupId(new ApiError(409, { ...body, channelId: null }))).toBeNull();
    expect(earlierGroupId(new ApiError(409, { ...body, channelId: 'x' }))).toBeNull();
    expect(earlierGroupId(new TypeError('Failed to fetch'))).toBeNull();
  });
});
