import { createStore, useStore } from 'zustand';
import { getSessionStamp, sessionStore } from '@/shared/api';

/** The thread a reply from the task card goes to. */
export interface DiscussionPlace {
  channelId: string;
  rootId: string;
}

/** The unsent reply of one thread. */
export interface DiscussionDraft {
  text: string;
  /**
   * The `clientMsgId` of each text that was sent and is not known to be posted: sent again, it is
   * posted once.
   */
  keys: Readonly<Record<string, string>>;
  /** The reply on its way, by its `clientMsgId`. */
  sending: string | null;
  error: unknown;
  /** The reply whose answer was lost: a read or an event may still show that it is posted. */
  lost: { body: string; clientMsgId: string } | null;
  /** When the api said that nobody may reply there. */
  forbiddenAt: number | null;
}

const EMPTY: DiscussionDraft = {
  text: '',
  keys: {},
  sending: null,
  error: null,
  lost: null,
  forbiddenAt: null,
};

type Drafts = Readonly<Record<string, DiscussionDraft>>;

/**
 * The replies typed on task cards, outside the card: closing it unmounts the field, and neither the
 * text nor a send that fails meanwhile may get lost. One per thread, so two tasks of one message
 * share it. In memory only: a reload of the page loses it. Here and not in the page, because
 * leaving a channel deletes what is unsent there.
 */
const store = createStore<Drafts>()(() => ({}));

// A draft belongs to the session it was typed in; an ordinary token refresh keeps the stamp.
let session = getSessionStamp();
sessionStore.subscribe(() => {
  if (session === getSessionStamp()) return;
  session = getSessionStamp();
  store.setState({}, true);
});

const prefixOf = (channelId: string) => `${channelId.toLowerCase()}/`;
const keyOf = ({ channelId, rootId }: DiscussionPlace) =>
  `${prefixOf(channelId)}${rootId.toLowerCase()}`;

export function getDiscussionDraft(place: DiscussionPlace): DiscussionDraft {
  return store.getState()[keyOf(place)] ?? EMPTY;
}

export function useDiscussionDraft(place: DiscussionPlace | null): DiscussionDraft {
  return useStore(store, (all) => (place ? all[keyOf(place)] : undefined) ?? EMPTY);
}

export function changeDiscussionDraft(
  place: DiscussionPlace,
  change: Partial<DiscussionDraft>,
): void {
  store.setState({ [keyOf(place)]: { ...getDiscussionDraft(place), ...change } });
}

/** Whether a reply is typed on a task card and not sent, in any thread of the channel. */
export function useHasDiscussionDraft(channelId: string): boolean {
  return useStore(store, (all) =>
    Object.entries(all).some(
      ([key, { text }]) => key.startsWith(prefixOf(channelId)) && text.trim() !== '',
    ),
  );
}

/** The person has left the channel: the answer to a reply on its way finds no draft. */
export function dropDiscussionDrafts(channelId: string): void {
  store.setState(
    Object.fromEntries(
      Object.entries(store.getState()).filter(([key]) => !key.startsWith(prefixOf(channelId))),
    ),
    true,
  );
}
