'use client';

import { useLayoutEffect } from 'react';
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

/** One stay of a form on screen, from its opening to its closing. */
interface Opening {
  /** Something was created while it was open: it is closing, and makes nothing more. */
  isDone: boolean;
  /** When a `keyUsed` came up in it, by `performance.now()`: its button means another thing now. */
  keyUsedAt: number;
}

/** A press on the button of a form. */
export interface FormPress {
  readonly id: string;
  readonly opening: Opening;
  readonly at: number;
}

/** Whether a failed request got no clear answer, so what it asked for may have been done. */
export function isAnswerLost(error: unknown): boolean {
  // The api refused the old token before it read the request.
  if (error instanceof SessionRefreshError) return false;
  const isRefusal =
    isApiError(error) && error.status >= 400 && error.status < 500 && error.status !== 408;
  return !isRefusal;
}

function failureOf(error: unknown, keyUsedCode: string): CreateFailure {
  if (getApiErrorCode(error)?.code === keyUsedCode) return { status: 'keyUsed', error };
  return { status: isAnswerLost(error) ? 'lost' : 'refused', error };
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
 *
 * A press belongs to the opening of the form it was made in. An opening creates one thing: it closes
 * then, and a press on it meanwhile (a double click) must not make a second one. A form opened after
 * that may send at once, however fast the person is.
 */
export function createAttemptStore<Content>(keyUsedCode: string) {
  type Attempt = CreateAttempt<Content>;
  const store = createStore<Readonly<Record<string, Attempt | undefined>>>()(() => ({}));
  /** The forms on screen. */
  const shown = new Map<string, Opening>();

  let session = getSessionStamp();
  sessionStore.subscribe(() => {
    if (session === getSessionStamp()) return;
    session = getSessionStamp();
    store.setState({}, true);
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

    /** Notes that the form of `id` is on screen. In time for the first press on it. */
    useShownForm(id: string, isShown: boolean): void {
      useLayoutEffect(() => {
        if (!isShown) return;
        shown.set(id, { isDone: false, keyUsedAt: -Infinity });
        return () => {
          shown.delete(id);
        };
      }, [id, isShown]);
    },

    /**
     * Call it in the event of the press, before anything that waits (a validation does): by the time
     * `run` is reached the form may have closed, or opened again. `null`: the form is not on screen.
     */
    press(id: string): FormPress | null {
      const opening = shown.get(id);
      return opening ? { id, opening, at: performance.now() } : null;
    },

    /** The person closed the form. What may be stored is remembered, a refusal they saw is not. */
    close(id: string): void {
      const attempt = get(id);
      if (attempt && !attempt.sending && attempt.unanswered.length === 0) forget(id);
    },

    /**
     * Sends `content`. `null` when there is nothing to tell: the form was closed or is closing, for
     * its thing exists; a request of `id` is already on its way; a `keyUsed` has only just come up in
     * the form (from then on a press makes a separate thing, and the second press of a double click
     * must not); or the session has ended meanwhile. `send` must come to an end (`withinTime`).
     */
    async run<Created>(
      press: FormPress | null,
      content: Content,
      send: (clientRequestId: string) => Promise<Created>,
    ): Promise<CreateOutcome<Created> | null> {
      if (press === null || press.opening.isDone) return null;
      const { id, opening } = press;
      if (press.at - opening.keyUsedAt < MOVED_PRESS_GUARD_MS) return null;
      const earlier = get(id);
      if (earlier?.sending) return null;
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
          // Also the form opened since: it shows this request, and closes with it.
          for (const one of [opening, shown.get(id)]) if (one) one.isDone = true;
          forget(id);
          return { status: 'created', created, isShown: shown.has(id) };
        }
        // Nothing leaves the browser, so nothing new is in doubt.
        failure = { status: 'refused', error: new Error('offline') };
      } catch (error) {
        if (sentIn !== getSessionStamp()) return null;
        failure = failureOf(error, keyUsedCode);
        if (failure.status === 'keyUsed') {
          // A form opened later says so from the start, so a press on it is meant.
          for (const one of [opening, shown.get(id)]) if (one) one.keyUsedAt = performance.now();
        }
      }
      const inDoubt = { lost: [...unanswered, content], refused: unanswered, keyUsed: [] };
      store.setState({
        [id]: { ...attempt, sending: false, unanswered: inDoubt[failure.status], failure },
      });
      return { ...failure, isShown: shown.has(id) };
    },
  };
}
