import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leaveFromAnotherTab, startTestSession } from '../lib/testing';
import { createAttemptStore } from './create-attempts';
import { ApiError, RequestTimeoutError, SessionRefreshError } from './http-client';

const KEY_USED = 'decision.client_request_id_reused';
const keyUsed = new ApiError(409, { code: KEY_USED, message: 'reused' });
const lost = new TypeError('Failed to fetch');

/** A store and the keys its requests were sent with. */
function setup() {
  const attempts = createAttemptStore<string>(KEY_USED);
  const keys: string[] = [];
  const save = (content: string, answer: () => Promise<string>, id = 'message') =>
    attempts.run(id, content, (key) => {
      keys.push(key);
      return answer();
    });
  const fail = (content: string, error: Error) => save(content, () => Promise.reject(error));
  const succeed = (content: string) => save(content, () => Promise.resolve('stored'));
  return { attempts, keys, save, fail, succeed };
}

describe('createAttemptStore', () => {
  beforeEach(() => {
    startTestSession();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['no connection', lost],
    ['a time limit', new RequestTimeoutError()],
    ['an abort', new DOMException('aborted', 'AbortError')],
    ['an answer that cannot be read', new SyntaxError('JSON')],
    ['408', new ApiError(408, undefined)],
    ['500', new ApiError(500, undefined)],
    ['503', new ApiError(503, undefined)],
  ])('keeps the key after %s, also for a changed content', async (_name, error) => {
    const { attempts, keys, fail, succeed } = setup();
    expect(await fail('one', error)).toMatchObject({ status: 'lost', isShown: false });
    expect(attempts.get('message')).toMatchObject({ content: 'one', unanswered: ['one'] });
    await fail('two', error);
    expect(attempts.get('message')).toMatchObject({ content: 'two', unanswered: ['one', 'two'] });

    expect(await succeed('two')).toEqual({
      status: 'created',
      created: 'stored',
      isShown: false,
    });
    expect(new Set(keys).size).toBe(1);
    expect(attempts.get('message')).toBeUndefined();
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + 1_000);
    await succeed('two');
    expect(new Set(keys).size).toBe(2);
  });

  it.each([
    ['400', new ApiError(400, undefined)],
    ['403', new ApiError(403, undefined)],
    ['429', new ApiError(429, undefined)],
    ['a session refresh that failed', new SessionRefreshError()],
  ])('takes %s for this request only', async (_name, error) => {
    const { attempts, keys, fail, succeed } = setup();
    expect(await fail('one', error)).toMatchObject({ status: 'refused', error });
    expect(attempts.get('message')?.unanswered).toEqual([]);

    // After a lost answer the same refusal leaves the earlier request in doubt.
    await fail('two', lost);
    await fail('three', error);
    expect(attempts.get('message')).toMatchObject({ content: 'three', unanswered: ['two'] });
    await succeed('two');
    expect(keys[0]).not.toBe(keys[1]);
    expect(new Set(keys.slice(1)).size).toBe(1);
  });

  it('ends the doubt when an earlier version is stored: the next one has its own key', async () => {
    const { attempts, keys, fail, succeed } = setup();
    await fail('one', lost);
    expect(await fail('two', keyUsed)).toMatchObject({ status: 'keyUsed' });
    expect(attempts.get('message')).toMatchObject({ content: 'two', unanswered: [] });
    // The second press of a double click must not make a separate thing.
    expect(await succeed('two')).toBeNull();
    expect(keys).toHaveLength(2);
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + 1_000);
    await succeed('two');
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('ignores a press right after a 409 also when the form was closed in between', async () => {
    const { attempts, keys, fail, succeed } = setup();
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
    await fail('one', lost);
    await fail('two', keyUsed);
    attempts.close('message');
    expect(attempts.get('message')).toBeUndefined();
    expect(await succeed('two')).toBeNull();
    expect(keys).toHaveLength(2);
    clock.mockReturnValue(now + 1_000);
    expect(await succeed('two')).toMatchObject({ status: 'created' });
  });

  it('ignores a press right after a success, and makes another thing on a later one', async () => {
    const { attempts, keys, save, succeed } = setup();
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
    expect(await succeed('one')).toMatchObject({ status: 'created' });
    // The form is still there while it closes, and the attempt is gone.
    expect(attempts.get('message')).toBeUndefined();
    expect(await succeed('one')).toBeNull();
    expect(keys).toHaveLength(1);
    // Another form is not held back.
    await save('one', () => Promise.resolve('stored'), 'another message');
    expect(keys).toHaveLength(2);
    clock.mockReturnValue(now + 1_000);
    expect(await succeed('one')).toMatchObject({ status: 'created' });
    expect(new Set(keys).size).toBe(3);
  });

  it('does not hold back a press of the next session', async () => {
    const { fail, succeed } = setup();
    vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    await fail('one', keyUsed);
    await leaveFromAnotherTab({ nextUserSignsIn: true });
    expect(await succeed('two')).toMatchObject({ status: 'created' });
  });

  it('sends nothing offline, and nothing new is in doubt', async () => {
    const { attempts, keys, succeed } = setup();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(await succeed('one')).toMatchObject({ status: 'refused' });
    expect(keys).toEqual([]);
    expect(attempts.get('message')).toMatchObject({ content: 'one', unanswered: [] });
  });

  it('sends one request at a time for one id', async () => {
    const { attempts, keys, save, succeed } = setup();
    let answer: (value: string) => void = () => undefined;
    const first = save('one', () => new Promise((resolve) => (answer = resolve)));
    expect(await succeed('one')).toBeNull();
    // Closed meanwhile: the request is remembered.
    attempts.close('message');
    expect(attempts.get('message')).toMatchObject({ content: 'one', sending: true });
    await save('other', () => Promise.resolve('stored'), 'another message');
    answer('stored');
    expect(await first).toMatchObject({ status: 'created' });
    expect(keys).toHaveLength(2);
  });

  it('forgets a refusal at the close and keeps a doubt', async () => {
    const { attempts, fail } = setup();
    await fail('one', new ApiError(403, undefined));
    attempts.close('message');
    expect(attempts.get('message')).toBeUndefined();
    await fail('one', lost);
    attempts.close('message');
    expect(attempts.get('message')).toMatchObject({ unanswered: ['one'] });
  });

  it('says whether the form is on screen when the answer comes', async () => {
    const { attempts, fail } = setup();
    const { rerender, unmount } = renderHook(
      ({ isShown }) => {
        attempts.useShownForm('message', isShown);
      },
      { initialProps: { isShown: true } },
    );
    expect(await fail('one', lost)).toMatchObject({ isShown: true });
    rerender({ isShown: false });
    expect(await fail('one', lost)).toMatchObject({ isShown: false });
    rerender({ isShown: true });
    unmount();
    expect(await fail('one', lost)).toMatchObject({ isShown: false });
  });

  it.each([
    ['a success', () => Promise.resolve('stored')],
    ['a failure', () => Promise.reject(lost)],
  ])('drops everything with the session, and %s that comes later', async (_name, answer) => {
    const { attempts, save, fail } = setup();
    await fail('kept', lost);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const late = save('one', () => held.then(answer));
    await leaveFromAnotherTab();
    expect(attempts.get('message')).toBeUndefined();
    release();
    expect(await late).toBeNull();
    expect(attempts.get('message')).toBeUndefined();
  });
});
