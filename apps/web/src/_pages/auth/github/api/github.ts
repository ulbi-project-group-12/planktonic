import { useMutation } from '@tanstack/react-query';
import { signInWithGithub } from '@/shared/api';

/** POST /api/auth/github/complete: the one-time ticket becomes the device session. */
export function useGithubComplete() {
  return useMutation({
    mutationFn: signInWithGithub,
    // Not the client's `always`: the page spends the ticket by itself, and only once. Failed at once,
    // the sign-in would have to start over at GitHub because of a moment without a network.
    networkMode: 'online',
  });
}
