import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  authReauth,
  authReauthSendCode,
  authTwoFactorDisable,
  authTwoFactorRecoveryCodes,
  authTwoFactorSetupConfirm,
  authTwoFactorSetupStart,
  getAuthTwoFactorStatusQueryKey,
  useAuthReauthStatus,
  useAuthTwoFactorStatus,
} from '@/shared/api';

export function useTwoFactorStatus() {
  return useAuthTwoFactorStatus();
}

function useInvalidateTwoFactorStatus() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: getAuthTwoFactorStatusQueryKey() });
}

export function useStartTwoFactorSetup() {
  return useMutation({ mutationFn: () => authTwoFactorSetupStart() });
}

export function useConfirmTwoFactorSetup() {
  const invalidate = useInvalidateTwoFactorStatus();
  return useMutation({
    mutationFn: (code: string) => authTwoFactorSetupConfirm({ code }),
    onSettled: invalidate,
  });
}

export function useDisableTwoFactor() {
  const invalidate = useInvalidateTwoFactorStatus();
  return useMutation({
    mutationFn: (body: { password: string; code: string }) => authTwoFactorDisable(body),
    onSettled: invalidate,
  });
}

export function useRegenerateRecoveryCodes() {
  const invalidate = useInvalidateTwoFactorStatus();
  return useMutation({
    mutationFn: (body: { password: string; code: string }) => authTwoFactorRecoveryCodes(body),
    onSettled: invalidate,
  });
}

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
