'use client';

import { useEffect } from 'react';
import { createStore, useStore } from 'zustand';
import { MOVED_PRESS_GUARD_MS } from '../lib/utils';
import { uuidv7 } from '../lib/uuidv7';
import { getApiErrorCode, isApiError } from './errors';
import { SessionRefreshError } from './http-client';
import { getSessionStamp, sessionStore } from './session';

/**
 * Why a create did not succeed: `lost`, no clear answer, so it may have been stored; `keyUsed`, an
 * earlier version is stored under the key and this content is not; `refused`, this request stored
 * nothing (it says nothing about the earlier ones).
 */
export interface CreateFailure {
  readonly status: 'lost' | 'keyUsed' | 'refused';
  readonly error: unknown;
}

/** One thing being created, until it is known what became of it. */
export interface CreateAttempt<Content> {
  readonly clientRequestId: string;
  /** What was sent last. */
  readonly content: Content;
  readonly sending: boolean;
  /** Everything sent under the key without a clear answer: any of it may be stored. */
  readonly unanswered: readonly Content[];
  /** Why the last request did not succeed. */
  readonly failure: CreateFailure | null;
}

export type CreateOutcome<Created> =
  /** `isShown`: a form of this attempt is on screen. It closes, or shows the failure itself. */
  | { readonly status: 'created'; readonly created: Created; readonly isShown: boolean }
  | (CreateFailure & { readonly isShown: boolean });

function failureOf(error: unknown, keyUsedCode: string): CreateFailure {
  if (getApiErrorCode(error)?.code === keyUsedCode) return { status: 'keyUsed', error };
  // The api refused the old token before it read the request.
  if (error instanceof SessionRefreshError) return { status: 'refused', error };
  const isRefusal =
    isApiError(error) && error.status >= 400 && error.status < 500 && error.status !== 408;
  return { status: isRefusal ? 'refused' : 'lost', error };
}

/**
 * Creates things whose api takes a `clientRequestId`, so that a repeat after a lost answer makes no
 * second one (UL-1037). Make one store per form, at module level: an attempt outlives its form,
 * which is unmounted when it closes. It goes with the session, and with the page.
 *
 * One key serves until the fate of everything sent under it is known, also when the content has
 * changed since: the server then stores the new content, or says that an earlier one is stored
 * (`keyUsedCode`). A new key at that point could make a second thing.
 *
 * `id` names what the form is about, for example the source message.
 */
export function createAttemptStore<Content>(keyUsedCode: string) {
  type Attempt = CreateAttempt<Content>;
  const store = createStore<Readonly<Record<string, Attempt | undefined>>>()(() => ({}));
  /** The forms on screen. */
  const shown = new Set<string>();
  /**
   * When the key of an id was last used up (`created` or `keyUsed`), by `performance.now()`: from then
   * on a press makes another thing. Outlives the closed form.
   */
  const settledAt = new Map<string, number>();

  let session = getSessionStamp();
  sessionStore.subscribe(() => {
    if (session === getSessionStamp()) return;
    session = getSessionStamp();
    store.setState({}, true);
    settledAt.clear();
  });

  const get = (id: string): Attempt | undefined => store.getState()[id];
  const forget = (id: string): void => {
    store.setState(
      Object.fromEntries(Object.entries(store.getState()).filter(([other]) => other !== id)),
      true,
    );
  };

  return {
    get,

    useAttempt: (id: string): Attempt | undefined => useStore(store, (all) => all[id]),

    /** Notes that the form of `id` is on screen. */
    useShownForm(id: string, isShown: boolean): void {
      useEffect(() => {
        if (!isShown) return;
        shown.add(id);
        return () => {
          shown.delete(id);
        };
      }, [id, isShown]);
    },

    /** The person closed the form. What may be stored is remembered, a refusal they saw is not. */
    close(id: string): void {
      const attempt = get(id);
      if (attempt && !attempt.sending && attempt.unanswered.length === 0) forget(id);
    },

    /**
     * Sends `content`. `null` when there is nothing to tell: a request of `id` is already on its way,
     * the last one has only just ended with `created` or `keyUsed` (from then on a press makes a
     * separate thing, and the second press of a double click must not), or the session has ended
     * meanwhile. `send` must come to an end (`withinTime`).
     */
    async run<Created>(
      id: string,
      content: Content,
      send: (clientRequestId: string) => Promise<Created>,
    ): Promise<CreateOutcome<Created> | null> {
      const earlier = get(id);
      if (earlier?.sending) return null;
      if (performance.now() - (settledAt.get(id) ?? -Infinity) < MOVED_PRESS_GUARD_MS) return null;
      const unanswered = earlier?.unanswered ?? [];
      const clientRequestId = earlier && unanswered.length > 0 ? earlier.clientRequestId : uuidv7();
      const attempt: Attempt = {
        clientRequestId,
        content,
        sending: true,
        unanswered,
        failure: null,
      };
      store.setState({ [id]: attempt });
      const sentIn = getSessionStamp();
      let failure: CreateFailure;
      try {
        if (navigator.onLine) {
          const created = await send(clientRequestId);
          if (sentIn !== getSessionStamp()) return null;
          // Before the form can be pressed again: it may stay for a moment while it closes.
          settledAt.set(id, performance.now());
          forget(id);
          return { status: 'created', created, isShown: shown.has(id) };
        }
        // Nothing leaves the browser, so nothing new is in doubt.
        failure = { status: 'refused', error: new Error('offline') };
      } catch (error) {
        if (sentIn !== getSessionStamp()) return null;
        failure = failureOf(error, keyUsedCode);
        if (failure.status === 'keyUsed') settledAt.set(id, performance.now());
      }
      const inDoubt = { lost: [...unanswered, content], refused: unanswered, keyUsed: [] };
      store.setState({
        [id]: { ...attempt, sending: false, unanswered: inDoubt[failure.status], failure },
      });
      return { ...failure, isShown: shown.has(id) };
    },
  };
}
