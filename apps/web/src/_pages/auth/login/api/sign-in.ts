import { useMutation } from '@tanstack/react-query';
import { completeTwoFactorSignIn, signIn } from '@/shared/api';

export function useSignIn() {
  return useMutation({ mutationFn: signIn });
}

export function useCompleteTwoFactorSignIn() {
  return useMutation({
    mutationFn: ({ ticket, code }: { ticket: string; code: string }) =>
      completeTwoFactorSignIn(ticket, code),
  });
}
