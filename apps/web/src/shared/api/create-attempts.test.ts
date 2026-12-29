import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leaveFromAnotherTab, startTestSession } from '../lib/testing';
import { createAttemptStore } from './create-attempts';
import { ApiError, RequestTimeoutError, SessionRefreshError } from './http-client';

const KEY_USED = 'decision.client_request_id_reused';
const keyUsed = new ApiError(409, { code: KEY_USED, message: 'reused' });
const lost = new TypeError('Failed to fetch');

/** A store with an open form, and the keys its requests were sent with. */
function setup() {
  const attempts = createAttemptStore<string>(KEY_USED);
  const keys: string[] = [];
  const show = (id: string) =>
    renderHook(
      ({ isShown }) => {
        attempts.useShownForm(id, isShown);
      },
      { initialProps: { isShown: true } },
    );
  const form = show('message');
  const sendWith = (
    press: ReturnType<typeof attempts.press>,
    content: string,
    answer: () => Promise<string>,
  ) =>
    attempts.run(press, content, (key) => {
      keys.push(key);
      return answer();
    });
  const save = (content: string, answer: () => Promise<string>, id = 'message') =>
    sendWith(attempts.press(id), content, answer);
  const fail = (content: string, error: Error) => save(content, () => Promise.reject(error));
  const succeed = (content: string) => save(content, () => Promise.resolve('stored'));
  const open = () => {
    form.rerender({ isShown: true });
  };
  const close = () => {
    attempts.close('message');
    form.rerender({ isShown: false });
  };
  const reopen = () => {
    close();
    open();
  };
  return { attempts, keys, show, form, sendWith, save, fail, succeed, open, close, reopen };
}

/** An answer given by hand. */
function later() {
  let answer: (value: string) => void = () => undefined;
  let refuse: (error: Error) => void = () => undefined;
  const promise = new Promise<string>((resolve, reject) => {
    answer = resolve;
    refuse = reject;
  });
  return { promise, answer, refuse };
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
    const { attempts, keys, fail, succeed, reopen } = setup();
    expect(await fail('one', error)).toMatchObject({ status: 'lost', isShown: true });
    expect(attempts.get('message')).toMatchObject({ content: 'one', unanswered: ['one'] });
    await fail('two', error);
    expect(attempts.get('message')).toMatchObject({ content: 'two', unanswered: ['one', 'two'] });

    expect(await succeed('two')).toEqual({
      status: 'created',
      created: 'stored',
      isShown: true,
    });
    expect(new Set(keys).size).toBe(1);
    expect(attempts.get('message')).toBeUndefined();
    reopen();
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

  it('ignores a press right after a 409 in the form it came up in, not in one opened later', async () => {
    const { attempts, keys, fail, succeed, save, close, open, reopen } = setup();
    vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    await fail('one', keyUsed);
    expect(await succeed('one')).toBeNull();
    // It was seen, and the form closed: the next one starts anew.
    reopen();
    expect(attempts.get('message')).toBeUndefined();
    expect(await fail('two', keyUsed)).toMatchObject({ status: 'keyUsed' });

    // It came while no form was open: the next one says so from the start.
    reopen();
    const first = later();
    const sent = save('three', () => first.promise);
    close();
    first.refuse(keyUsed);
    await sent;
    open();
    expect(attempts.get('message')?.failure?.status).toBe('keyUsed');
    expect(await fail('three', lost)).toMatchObject({ status: 'lost' });

    // It came up in a form that was opened meanwhile.
    const second = later();
    const again = save('four', () => second.promise);
    reopen();
    second.refuse(keyUsed);
    await again;
    expect(await succeed('four')).toBeNull();
    expect(keys).toHaveLength(5);
  });

  it('judges a press by its own time, however long the form took to validate', async () => {
    const { attempts, sendWith, fail } = setup();
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
    await fail('one', keyUsed);
    const press = attempts.press('message');
    clock.mockReturnValue(now + 1_000);
    expect(await sendWith(press, 'one', () => Promise.resolve('stored'))).toBeNull();
  });

  it('creates one thing per opening, and the next one at once', async () => {
    const { attempts, keys, sendWith, succeed, reopen } = setup();
    vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    // Pressed before the answer, validated after it.
    const early = attempts.press('message');
    expect(await succeed('one')).toMatchObject({ status: 'created' });
    expect(attempts.get('message')).toBeUndefined();
    expect(await succeed('one')).toBeNull();
    reopen();
    expect(await sendWith(early, 'one', () => Promise.resolve('stored'))).toBeNull();
    expect(keys).toHaveLength(1);

    expect(await succeed('one')).toMatchObject({ status: 'created' });
    reopen();
    expect(await succeed('two')).toMatchObject({ status: 'created' });
    expect(new Set(keys).size).toBe(3);
  });

  it('closes both the form that sent the request and the one opened since', async () => {
    const { attempts, keys, sendWith, save, succeed, reopen } = setup();
    const { promise, answer } = later();
    const early = attempts.press('message');
    const sent = save('one', () => promise);
    reopen();
    answer('stored');
    await sent;
    expect(await succeed('one')).toBeNull();
    expect(await sendWith(early, 'one', () => Promise.resolve('stored'))).toBeNull();
    expect(keys).toHaveLength(1);
  });

  it('drops a press made before a 409 that came after the form was closed', async () => {
    const { attempts, keys, sendWith, save, close } = setup();
    const { promise, refuse } = later();
    const early = attempts.press('message');
    const sent = save('one', () => promise);
    close();
    refuse(keyUsed);
    await sent;
    expect(await sendWith(early, 'one', () => Promise.resolve('stored'))).toBeNull();
    expect(keys).toHaveLength(1);
  });

  it('takes no press while the form is closed', async () => {
    const { attempts, keys, succeed, close } = setup();
    close();
    expect(attempts.press('message')).toBeNull();
    expect(await succeed('one')).toBeNull();
    expect(keys).toEqual([]);
  });

  it('sends nothing offline, and nothing new is in doubt', async () => {
    const { attempts, keys, succeed } = setup();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(await succeed('one')).toMatchObject({ status: 'refused' });
    expect(keys).toEqual([]);
    expect(attempts.get('message')).toMatchObject({ content: 'one', unanswered: [] });
  });

  it('sends one request at a time for one id', async () => {
    const { attempts, keys, show, save, succeed } = setup();
    show('another message');
    const { promise, answer } = later();
    const first = save('one', () => promise);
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
    const { attempts, sendWith, form, open, close } = setup();
    const outcomeAfter = (leave: () => void) => {
      const press = attempts.press('message');
      leave();
      return sendWith(press, 'one', () => Promise.reject(lost));
    };
    expect(await outcomeAfter(() => undefined)).toMatchObject({ isShown: true });
    expect(await outcomeAfter(close)).toMatchObject({ isShown: false });
    open();
    expect(await outcomeAfter(form.unmount)).toMatchObject({ isShown: false });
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

  /**
   * Random series of openings, closings, presses (some validated late), answers and pauses against a
   * server that keeps things by key.
   */
  it.each(Array.from({ length: 60 }, (_, seed) => seed))(
    'makes one thing per opening and leaves no press without a sign (series %i)',
    async (seed) => {
      let state = seed + 1;
      const random = (below: number) => {
        state = (state * 48_271) % 2_147_483_647;
        return state % below;
      };
      const attempts = createAttemptStore<string>(KEY_USED);
      const form = renderHook(
        ({ isShown }) => {
          attempts.useShownForm('message', isShown);
        },
        { initialProps: { isShown: false } },
      );
      let now = 1_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);

      interface Window {
        made: number;
        /** When a 409 came up in it. */
        toldAt: number[];
        isDone: boolean;
      }
      const stored = new Map<string, string>();
      /** The window on screen, and the request under way. */
      const live: {
        window: Window | null;
        request: { answer: (kind: number) => void } | null;
      } = { window: null, request: null };
      const waiting: (() => Promise<void>)[] = [];
      let isAttemptOver = true;
      let requests = 0;
      /** Presses that were sent, or not, against the rule. */
      const mistakes: string[] = [];

      const show = (isShown: boolean) => {
        if (!isShown) attempts.close('message');
        live.window = isShown ? { made: 0, toldAt: [], isDone: false } : null;
        form.rerender({ isShown });
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
      const press = () => {
        const from = live.window;
        const at = now;
        const pressed = attempts.press('message');
        const content = `text ${String(random(2))}`;
        const run = async () => {
          const wasSending = attempts.get('message')?.sending ?? false;
          const wasDone = from?.isDone ?? false;
          const before = requests;
          const outcome = attempts.run(pressed, content, (key) => {
            requests += 1;
            isAttemptOver = false;
            return new Promise<string>((resolve, reject) => {
              live.request = {
                answer: (kind) => {
                  live.request = null;
                  isAttemptOver = true;
                  if (kind === 0) {
                    reject(lost);
                    return;
                  }
                  if (kind === 1) {
                    reject(new ApiError(403, undefined));
                    return;
                  }
                  const earlier = stored.get(key);
                  if (earlier !== undefined && earlier !== content) {
                    for (const one of new Set([from, live.window])) one?.toldAt.push(now);
                    reject(keyUsed);
                    return;
                  }
                  if (earlier === undefined && from) from.made += 1;
                  stored.set(key, content);
                  if (kind === 2) {
                    reject(lost);
                    return;
                  }
                  for (const one of new Set([from, live.window])) if (one) one.isDone = true;
                  resolve('stored');
                },
              };
            });
          });
          await Promise.resolve();
          // Not sent only when the person has a sign: the thing exists and the window goes, the request
          // is under way, or a message has just come up in this window.
          const isTold = from?.toldAt.some((time) => at - time < 500) ?? false;
          const isMeant = from !== null && !wasDone && !wasSending && !isTold;
          if (requests > before !== isMeant) mistakes.push(`${String(at)}: ${String(isMeant)}`);
          void outcome;
        };
        if (random(3) === 0) waiting.push(run);
        else void run();
      };

      for (let step = 0; step < 120; step += 1) {
        const { window } = live;
        const action = random(6);
        // Closing takes a while: more presses may hit the window meanwhile.
        if (window?.isDone && random(2) === 0) show(false);
        else if (action === 0) show(window === null);
        else if (action <= 2) press();
        else if (action === 3) live.request?.answer(random(5));
        else if (action === 4) void waiting.shift()?.();
        else now += random(400);
        if (window && window !== live.window) {
          expect(window.made).toBeLessThanOrEqual(1 + window.toldAt.length);
        }
        await settle();
        expect(attempts.get('message')?.sending ?? false).toBe(!isAttemptOver);
      }
      expect(mistakes).toEqual([]);
      expect(requests).toBeGreaterThan(0);
    },
  );
});
