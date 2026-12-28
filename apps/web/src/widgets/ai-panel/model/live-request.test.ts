import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AI_DELTA_EVENT, AI_STATUS_EVENT, type AiStatusEvent } from '@app/contracts';
import {
  createQueryClient,
  getAiRequestGetQueryKey,
  sessionStore,
  type AiRequest,
  type AppSocket,
} from '@/shared/api';
import { AI_REQUEST_MOCK_ID as ID, aiRequestMock } from '@/shared/api-mocks';
import { getAnswerPreview, keepAnswerPreview } from './answer-preview';
import { subscribeToAiEvents } from './live-request';

const OTHER = `${ID.slice(0, -1)}2`;
const KEY = getAiRequestGetQueryKey(ID);

/** The question as the open panel holds it: `reads` answers its reads one by one. */
function follow(initialData?: AiRequest) {
  const queryClient = createQueryClient({ retry: false });
  const reads: ((request: AiRequest) => void)[] = [];
  const observer = new QueryObserver<AiRequest>(queryClient, {
    queryKey: KEY,
    queryFn: () => new Promise((resolve) => reads.push(resolve)),
    initialData,
    staleTime: Infinity,
  });
  onTestFinished(observer.subscribe(() => undefined));

  const listeners = new Map<string, (payload: unknown) => void>();
  const socket = {
    on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
    off: (event: string) => listeners.delete(event),
  } as unknown as Pick<AppSocket, 'on' | 'off'>;
  const onHeard = vi.fn();
  const stop = subscribeToAiEvents(queryClient, socket, {
    requestId: () => ID,
    isSending: () => false,
    onHeard,
    mayRead: () => true,
  });
  onTestFinished(stop);
  return {
    queryClient,
    reads,
    stop,
    listeners,
    onHeard,
    shown: () => queryClient.getQueryData<AiRequest>(KEY),
    status: (status: AiStatusEvent['status'], change: Partial<AiStatusEvent> = {}) => {
      listeners.get(AI_STATUS_EVENT)?.({
        requestId: ID,
        status,
        position: null,
        error: null,
        ...change,
      });
    },
    delta: (index: number, text: string, requestId = ID) => {
      listeners.get(AI_DELTA_EVENT)?.({ requestId, index, text });
    },
  };
}

/** Lets everything that waits for no answer finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  sessionStore.setState({ accessToken: 'token' });
});

afterEach(() => {
  sessionStore.setState({ accessToken: undefined });
  keepAnswerPreview(null);
});

describe('ai:status', () => {
  it('moves the question on screen without a request', async () => {
    const panel = follow(aiRequestMock('queued'));
    panel.status('QUEUED', { position: 1, etaMs: 5000 });
    expect(panel.shown()).toMatchObject({ status: 'QUEUED', position: 1, etaMs: 5000 });
    panel.status('RUNNING');
    expect(panel.shown()).toMatchObject({ status: 'RUNNING', position: null });
    expect(panel.shown()?.etaMs).toBeUndefined();
    await settle();
    expect(panel.reads).toHaveLength(0);
  });

  it('creates nothing for a request this tab does not show', () => {
    const panel = follow(aiRequestMock('queued'));
    panel.status('RUNNING', { requestId: OTHER });
    expect(panel.queryClient.getQueryCache().getAll()).toHaveLength(1);
    expect(panel.shown()?.status).toBe('QUEUED');
  });

  it.each(['done', 'cancelled', 'error'] as const)(
    'leaves a question that is %s alone',
    async (state) => {
      const panel = follow(aiRequestMock(state));
      panel.status('RUNNING');
      panel.status('DONE');
      await settle();
      expect(panel.shown()).toEqual(aiRequestMock(state));
      expect(panel.reads).toHaveLength(0);
    },
  );

  it('reads the result once when the question ends', async () => {
    const panel = follow(aiRequestMock('running'));
    panel.status('DONE');
    await settle();
    expect(panel.shown()?.status).toBe('RUNNING');
    expect(panel.reads).toHaveLength(1);
    panel.reads[0]!(aiRequestMock('done'));
    await vi.waitFor(() => {
      expect(panel.shown()).toEqual(aiRequestMock('done'));
    });
  });

  it('starts the preview anew when a running question is said to start', () => {
    const panel = follow(aiRequestMock('running'));
    panel.delta(0, 'Old ');
    panel.delta(1, 'run');
    // `QUEUED` between the two runs got lost, and so does piece 0 of the new one.
    panel.status('RUNNING');
    expect(getAnswerPreview(ID)).toBeNull();
    panel.delta(2, ' and the new one');
    expect(getAnswerPreview(ID)).toBeNull();
  });

  // Late, or true: the api puts a request back after an error of the provider.
  it('asks the api when a running question is said to be queued', async () => {
    const panel = follow(aiRequestMock('running'));
    panel.delta(0, 'Old run');
    panel.status('QUEUED', { position: 2 });
    expect(panel.shown()?.status).toBe('RUNNING');
    expect(getAnswerPreview(ID)).toBeNull();
    await settle();
    panel.reads[0]!(aiRequestMock('queued'));
    await vi.waitFor(() => {
      expect(panel.shown()?.status).toBe('QUEUED');
    });
    expect(panel.reads).toHaveLength(1);
  });

  it('is not undone by an older read that answers later', async () => {
    const panel = follow(aiRequestMock('queued'));
    void panel.queryClient.refetchQueries({ queryKey: KEY });
    await settle();
    panel.status('RUNNING');
    panel.reads[0]!(aiRequestMock('queued'));
    await settle();
    expect(panel.shown()?.status).toBe('RUNNING');
    // The read it replaced may have known more than the event.
    expect(panel.reads).toHaveLength(2);
    panel.reads[1]!(aiRequestMock('done'));
    await vi.waitFor(() => {
      expect(panel.shown()?.status).toBe('DONE');
    });
  });

  it('replaces the first read of a reopened panel, which may be older', async () => {
    const panel = follow();
    await settle();
    expect(panel.reads).toHaveLength(1);
    panel.status('DONE');
    panel.reads[0]!(aiRequestMock('running'));
    await settle();
    expect(panel.shown()).toBeUndefined();
    panel.reads[1]!(aiRequestMock('done'));
    await vi.waitFor(() => {
      expect(panel.shown()?.status).toBe('DONE');
    });
  });

  it('ignores an invalid payload', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const panel = follow(aiRequestMock('queued'));
    panel.listeners.get(AI_STATUS_EVENT)?.({ requestId: ID, status: 'LOST' });
    panel.listeners.get(AI_DELTA_EVENT)?.({ requestId: ID, index: -1, text: 'x' });
    expect(panel.shown()).toEqual(aiRequestMock('queued'));
    expect(getAnswerPreview(ID)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('ai:delta', () => {
  it('is dropped for another request and for a question that has ended', () => {
    const panel = follow(aiRequestMock('running'));
    panel.delta(0, 'Not asked here', OTHER);
    expect(getAnswerPreview(OTHER)).toBeNull();
    panel.queryClient.setQueryData(KEY, aiRequestMock('cancelled'));
    panel.delta(0, 'Too late');
    expect(getAnswerPreview(ID)).toBeNull();
  });
});

describe('a sign of life', () => {
  it('is a valid event of the question on screen only', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const panel = follow(aiRequestMock('running'));
    panel.status('RUNNING', { requestId: OTHER });
    panel.delta(0, 'Theirs', OTHER);
    panel.listeners.get(AI_STATUS_EVENT)?.({ requestId: ID, status: 'LOST' });
    panel.listeners.get(AI_DELTA_EVENT)?.({ requestId: ID, index: -1, text: 'x' });
    expect(panel.onHeard).not.toHaveBeenCalled();
    panel.status('RUNNING');
    panel.delta(0, 'Mine');
    expect(panel.onHeard.mock.calls).toEqual([[ID], [ID]]);
    warn.mockRestore();
  });
});

describe('the end of the session', () => {
  it.each([
    ['nobody', undefined],
    ['somebody else', 'token of another account'],
  ])('lets nothing through to %s', async (_who, next) => {
    const panel = follow(aiRequestMock('queued'));
    const cancelQueries = vi.spyOn(panel.queryClient, 'cancelQueries');
    sessionStore.setState({ accessToken: undefined });
    sessionStore.setState({ accessToken: next });
    panel.status('RUNNING');
    panel.status('DONE');
    panel.delta(0, 'Secret of A');
    await settle();
    expect(panel.shown()).toEqual(aiRequestMock('queued'));
    expect(getAnswerPreview(ID)).toBeNull();
    expect(cancelQueries).not.toHaveBeenCalled();
    expect(panel.reads).toHaveLength(0);
    expect(panel.onHeard).not.toHaveBeenCalled();
  });

  it('starts no read when it ends while the old one is being stopped', async () => {
    const panel = follow(aiRequestMock('running'));
    panel.status('DONE');
    sessionStore.setState({ accessToken: undefined });
    await settle();
    expect(panel.reads).toHaveLength(0);
  });
});
