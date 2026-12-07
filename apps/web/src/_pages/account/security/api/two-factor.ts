import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  authTwoFactorDisable,
  authTwoFactorRecoveryCodes,
  authTwoFactorSetupConfirm,
  authTwoFactorSetupStart,
  getAuthTwoFactorStatusQueryKey,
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
