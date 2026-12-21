'use client';

import { useIsMutating, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { isAiTerminalStatus } from '@app/contracts';
import {
  getAiRequestCreateMutationKey,
  getAiRequestGetQueryKey,
  getSessionGeneration,
  hasApiStatus,
  useAiRequestCancel,
  useAiRequestCreate,
  useAiRequestGet,
  type AiRequest,
  type AiRequestCreateMutationVariables,
} from '@/shared/api';
import {
  clearStoredRequestId,
  readStoredRequestId,
  storeRequestId,
  subscribeStoredRequestId,
} from './stored-request';

export const AI_POLL_INTERVAL_MS = 1500;

/** The id is gone, or was never ours: another account, or a value the api cannot read. */
function isLost(error: unknown): boolean {
  return hasApiStatus(error, 404) || hasApiStatus(error, 400);
}

/**
 * One question of the panel: sending it, following its status and cancelling it. The status
 * lives in the query cache under the key of `GET /ai/requests/:id`; only the id is kept outside.
 */
export function useAiQuestion(workspaceSlug: string) {
  const queryClient = useQueryClient();
  const requestId = useSyncExternalStore(
    subscribeStoredRequestId,
    () => readStoredRequestId(workspaceSlug),
    () => null,
  );
  // A repeat of the same question keeps its id, so a lost answer to the POST costs nothing.
  const attemptRef = useRef<{ question: string; clientRequestId: string } | null>(null);
  const inFlightRef = useRef(false);

  const put = (request: AiRequest) => {
    queryClient.setQueryData(getAiRequestGetQueryKey(request.id), request);
  };

  const create = useAiRequestCreate({
    mutation: {
      onMutate: () => ({ generation: getSessionGeneration() }),
      // Here and not in `mutate()`: it must run even if the panel was closed meanwhile.
      onSuccess: (created, _variables, sent) => {
        // The answer of a session that has ended since belongs to nobody now.
        if (sent.generation !== getSessionGeneration()) return;
        attemptRef.current = null;
        put(created);
        storeRequestId(workspaceSlug, created.id);
      },
      onSettled: () => {
        inFlightRef.current = false;
      },
    },
  });

  // Also counts a question sent before the panel was closed and reopened.
  const sending =
    useIsMutating({
      mutationKey: getAiRequestCreateMutationKey(),
      predicate: (mutation) => {
        const variables = mutation.state.variables as AiRequestCreateMutationVariables | undefined;
        return variables?.data.scope.workspaceSlug === workspaceSlug;
      },
    }) > 0;

  const request = useAiRequestGet(requestId ?? '', {
    query: {
      enabled: requestId !== null,
      // A failed read keeps the last state and goes on; only a finished or lost request stops.
      refetchInterval: (query) => {
        const status = query.state.data?.status;
        if (status && isAiTerminalStatus(status)) return false;
        return isLost(query.state.error) ? false : AI_POLL_INTERVAL_MS;
      },
    },
  });

  const lost = requestId !== null && isLost(request.error);
  useEffect(() => {
    if (lost) clearStoredRequestId(workspaceSlug);
  }, [lost, workspaceSlug]);

  const cancel = useAiRequestCancel({
    mutation: {
      onMutate: () => ({ generation: getSessionGeneration() }),
      onSuccess: async (cancelled, _variables, sent) => {
        if (sent.generation !== getSessionGeneration()) return;
        // A poll still on its way must not bring the old status back.
        await queryClient.cancelQueries({ queryKey: getAiRequestGetQueryKey(cancelled.id) });
        put(cancelled);
      },
      // Most often `409`: it finished first. The next read tells how.
      onError: (_error, { requestId: id }) => {
        void queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(id) });
      },
    },
  });

  return {
    requestId,
    request: requestId === null ? undefined : request.data,
    sending,
    sendError: create.error,
    send: (question: string) => {
      // Two key presses can arrive before `sending` reaches the form.
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      if (attemptRef.current?.question !== question) {
        attemptRef.current = { question, clientRequestId: crypto.randomUUID() };
      }
      create.mutate({
        data: {
          kind: 'QA',
          scope: { type: 'WORKSPACE', workspaceSlug },
          question,
          clientRequestId: attemptRef.current.clientRequestId,
        },
      });
    },
    cancelling: cancel.isPending,
    cancelError:
      cancel.variables?.requestId === requestId && !hasApiStatus(cancel.error, 409)
        ? cancel.error
        : null,
    cancel: () => {
      if (requestId !== null) cancel.mutate({ requestId });
    },
    startNew: () => {
      cancel.reset();
      create.reset();
      clearStoredRequestId(workspaceSlug);
    },
  };
}
