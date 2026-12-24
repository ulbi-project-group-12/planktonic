import { useMutation } from '@tanstack/react-query';
import { authReauth, authReauthSendCode, useAuthReauthStatus } from '@/shared/api';

/** How this account re-authenticates (UL-484): its password, or a code mailed to its address. */
export function useReauthStatus(enabled: boolean) {
  return useAuthReauthStatus({ query: { enabled, staleTime: 0 } });
}

export function useSendReauthCode() {
  return useMutation({ mutationFn: () => authReauthSendCode() });
}

export function useReauthenticate() {
  return useMutation({
    mutationFn: (body: { password: string } | { code: string }) => authReauth(body),
  });
}
