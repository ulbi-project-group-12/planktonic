import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  authRevokeOtherSessions,
  authRevokeSession,
  getAuthListSessionsQueryKey,
  hasApiStatus,
  useAuthListSessions,
  type AuthListSessions200Item,
} from '@/shared/api';

export type AuthSession = AuthListSessions200Item;

export function getAuthSessionsQueryKey() {
  return getAuthListSessionsQueryKey();
}

export function useAuthSessions() {
  return useAuthListSessions();
}

function useInvalidateSessions() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: getAuthListSessionsQueryKey() });
}

async function terminateSession(sessionId: string): Promise<void> {
  try {
    await authRevokeSession(sessionId);
  } catch (error) {
    // Already ended (from another device, or expired): that is what the user asked for.
    if (!hasApiStatus(error, 404)) throw error;
  }
}

// Both mutations reload the list on failure too: a request whose answer was lost may still have
// ended the session, and the list must show what the server has, not what the client assumes.
export function useTerminateSession() {
  const invalidate = useInvalidateSessions();
  return useMutation({ mutationFn: terminateSession, onSettled: invalidate });
}

export function useTerminateOtherSessions() {
  const invalidate = useInvalidateSessions();
  return useMutation({
    mutationFn: () => authRevokeOtherSessions(),
    onSettled: invalidate,
  });
}
