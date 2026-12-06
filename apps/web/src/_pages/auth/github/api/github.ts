import { useMutation } from '@tanstack/react-query';
import { signInWithGithub } from '@/shared/api';

/** POST /api/auth/github/complete: the one-time ticket becomes the device session. */
export function useGithubComplete() {
  return useMutation({ mutationFn: signInWithGithub });
}
