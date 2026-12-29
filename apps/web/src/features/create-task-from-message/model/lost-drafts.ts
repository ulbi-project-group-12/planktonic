import { useEffect, useLayoutEffect } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { onChannelsLost, onProjectLost } from '@/entities/channel';
import {
  channelGetById,
  getAiRequestGetQueryKey,
  getSessionStamp,
  hasApiStatus,
  registerCatchUp,
  sessionStore,
} from '@/shared/api';
import { copyTextToClipboard } from '@/shared/lib';
import { dismissToast, toast, type ToastInput } from '@/shared/ui/toast';
import {
  getThreadDrafts,
  threadsIn,
  threadsWithDrafts,
  withholdDrafts,
  type WithheldDrafts,
} from './task-drafts-store';

/** Long enough for somebody who was not looking at the screen: the text is nowhere else. */
const TYPED_TOAST_MS = 10 * 60_000;

type Tell = (lost: WithheldDrafts) => void;

/** The words of the last "Suggest tasks" button on screen: they may be needed after it has gone. */
let tellLost: Tell = () => undefined;

/**
 * Access to these threads is lost (UL-1075): their drafts were written from what the person may not
 * read any more, so they go at once, on screen or not, and the person is told in one notice, with
 * the text they typed to copy. A second sign of the same loss finds nothing left and says nothing.
 */
export function loseDrafts(queryClient: QueryClient, keys: readonly string[]): void {
  const lost = keys.flatMap((key) => {
    const current = getThreadDrafts(key);
    const withheld = withholdDrafts(key);
    for (const id of [current?.requestId, current?.previous?.requestId]) {
      // With a read under way: it was asked before the loss.
      if (id) queryClient.removeQueries({ queryKey: getAiRequestGetQueryKey(id), exact: true });
    }
    return withheld ?? [];
  });
  const all: WithheldDrafts = {
    wasShown: lost.some(({ wasShown }) => wasShown),
    typed: lost.flatMap(({ typed }) => typed),
    unknown: lost.reduce((sum, { unknown }) => sum + unknown, 0),
    toCheck: lost.flatMap(({ toCheck }) => toCheck),
  };
  if (all.wasShown || all.typed.length > 0 || all.unknown > 0 || all.toCheck.length > 0) {
    tellLost(all);
  }
}

/**
 * After a reconnect: an event sent meanwhile is lost, and nothing else reads a channel that is not
 * open. So each channel with a list is asked for. A failed read proves nothing, and a refusal says
 * nothing about a list that came after the question.
 */
async function recheckDrafts(queryClient: QueryClient): Promise<void> {
  const channels = new Map<string, { slug: string; lists: Map<string, string | null> }>();
  for (const { key, place } of threadsWithDrafts()) {
    const channel = channels.get(place.channelId) ?? {
      slug: place.workspaceSlug,
      lists: new Map<string, string | null>(),
    };
    channel.lists.set(key, getThreadDrafts(key)?.requestId ?? null);
    channels.set(place.channelId, channel);
  }
  await Promise.all(
    [...channels].map(async ([channelId, { slug, lists }]) => {
      try {
        await channelGetById(slug, channelId);
      } catch (error) {
        if (!hasApiStatus(error, 403) && !hasApiStatus(error, 404)) return;
        // After a sign-out there is none.
        const same = [...lists].filter(([key, id]) => getThreadDrafts(key)?.requestId === id);
        loseDrafts(
          queryClient,
          same.map(([key]) => key),
        );
      }
    }),
  );
}

const watched = new WeakSet<QueryClient>();

/** Follows the events, and the refusal of the thread on screen, for the drafts of every thread. */
export function useLostDrafts(key: string, isRefused: boolean): void {
  const queryClient = useQueryClient();
  const tell = useTellLost();
  useLayoutEffect(() => {
    tellLost = tell;
  });
  useEffect(() => {
    // Never stopped: the drafts outlive the panel, and the client lives as long as the tab.
    if (watched.has(queryClient)) return;
    watched.add(queryClient);
    onChannelsLost(queryClient, (ids) => {
      loseDrafts(
        queryClient,
        threadsIn(({ channelId }) => ids.includes(channelId.toLowerCase())),
      );
    });
    onProjectLost(queryClient, (project) => {
      loseDrafts(
        queryClient,
        threadsIn(
          ({ workspaceSlug, projectKey }) =>
            workspaceSlug === project.workspaceSlug && projectKey === project.projectKey,
        ),
      );
    });
    // Not waited for, as `useKeptTextsOf` does: nothing on screen depends on it.
    registerCatchUp(() => {
      void recheckDrafts(queryClient);
      return Promise.resolve();
    });
  }, [queryClient]);
  // Before the paint: the refusal and the drafts are never on screen together.
  useLayoutEffect(() => {
    if (isRefused) loseDrafts(queryClient, [key]);
  }, [queryClient, key, isRefused]);
}

/**
 * For the page of a channel: the api refuses the channel, and the panel with the window has gone with
 * the page, or its messages, and the panel is still there.
 */
export function useDraftsOfRefusedChannel(channelId: string, isRefused: boolean): void {
  const queryClient = useQueryClient();
  // Before the paint, as above.
  useLayoutEffect(() => {
    if (!isRefused) return;
    const id = channelId.toLowerCase();
    loseDrafts(
      queryClient,
      threadsIn((place) => place.channelId.toLowerCase() === id),
    );
  }, [queryClient, channelId, isRefused]);
}

function useTellLost(): Tell {
  const t = useTranslations('task.aiDrafts');

  /** A notice with the button that copies `text`: it goes with the session, as the text would. */
  const offer = (text: string, input: ToastInput) => {
    const stamp = getSessionStamp();
    const id = toast({
      ...input,
      duration: TYPED_TOAST_MS,
      // One Escape too many, meant for the window that has just gone, must not take the text.
      keepOnEscape: true,
      onRemoved: () => {
        stop();
      },
      action: {
        label: t('lost.copyText'),
        onClick: () => {
          // A sign-out under way has changed the stamp already and tells its listeners at its end.
          if (stamp === getSessionStamp()) void copy(text, stamp);
        },
      },
    });
    const stop = sessionStore.subscribe(() => {
      if (stamp === getSessionStamp()) return;
      dismissToast(id);
    });
  };

  const copy = async (text: string, stamp: string) => {
    const isCopied = await copyTextToClipboard(text);
    if (stamp !== getSessionStamp()) return;
    if (isCopied) toast({ palette: 'success', title: t('lost.copied') });
    // The button has closed its notice, and the text is nowhere else.
    else offer(text, { palette: 'danger', title: t('lost.copyFailed') });
  };

  return ({ typed, unknown, toCheck }) => {
    const input: ToastInput = {
      palette: 'warning',
      title: t('lost.title'),
      description: [
        t('lost.reason'),
        ...(unknown > 0 ? [t('lost.unknown', { count: unknown })] : []),
        ...(toCheck.length > 0 ? [t('stoppedUnconfirmed', { keys: toCheck.join(', ') })] : []),
        ...(typed.length > 0 ? [t('lost.typed')] : []),
      ].join(' '),
    };
    if (typed.length > 0) offer(typed.join('\n\n'), input);
    else toast(input);
  };
}
