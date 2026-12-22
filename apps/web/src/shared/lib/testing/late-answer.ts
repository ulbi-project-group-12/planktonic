import type { QueryClient } from '@tanstack/react-query';
import { onTestFinished, vi } from 'vitest';
import {
  clearSignedOutFlag,
  ensureSessionHandlers,
  sessionStore,
  setAccessTokenProvider,
  setRefreshHandler,
  SIGNED_OUT_FLAG_KEY,
  signIn,
} from '../../api';

/** Test-only: this tab is signed in, as one of its pages is. Undone when the test ends. */
export function startTestSession(): void {
  clearSignedOutFlag();
  sessionStore.setState({ accessToken: 'first-token', restoreStatus: 'done', signedOut: false });
  ensureSessionHandlers();
  onTestFinished(() => {
    sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle', signedOut: false });
    setAccessTokenProvider(undefined);
    setRefreshHandler(undefined);
    clearSignedOutFlag();
  });
}

/**
 * Test-only: the sign-out button is pressed in another tab, and this tab drops its cache as the
 * session gate does. With `nextUserSignsIn` somebody else then signs in here.
 */
export async function leaveFromAnotherTab({
  queryClient,
  nextUserSignsIn = false,
}: { queryClient?: QueryClient; nextUserSignsIn?: boolean } = {}): Promise<void> {
  const marker = crypto.randomUUID();
  localStorage.setItem(SIGNED_OUT_FLAG_KEY, marker);
  window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_FLAG_KEY, newValue: marker }));
  queryClient?.clear();
  if (nextUserSignsIn) await signIn({ email: 'bob@example.com', password: 'password-123' });
}

/**
 * Test-only: an api answer held back until `answer()`. Use `handler` as the MSW resolver;
 * `asked` resolves once the request has arrived.
 */
export function holdAnswer(respond: () => Response) {
  let answer: () => void = () => undefined;
  let arrive: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const asked = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const handler = async () => {
    arrive();
    await released;
    return respond();
  };
  return { asked, answer, handler };
}

/**
 * Test-only: keeps every `cancelQueries` of the client waiting until `release()`, so a mutation
 * stays in its `onMutate`, between the click and the request.
 */
export function holdCancelQueries(queryClient: QueryClient) {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cancel = vi.spyOn(queryClient, 'cancelQueries').mockReturnValue(released);
  return { cancel, release };
}
