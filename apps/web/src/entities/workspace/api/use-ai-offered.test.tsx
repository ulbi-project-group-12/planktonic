import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, getWorkspaceGetBySlugQueryOptions } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AI_OFFER_UNKNOWN_INTERVAL_MS, useAiOffered } from './use-ai-offered';

function Probe() {
  return <p>{useAiOffered('team') ? 'offered' : 'not offered'}</p>;
}

/** The workspace answers with these values of `aiEnabled` one by one; the last one stays. */
function answer(...values: (boolean | undefined)[]) {
  const asked = vi.fn();
  server.use(
    http.get('*/api/workspaces/:slug', () => {
      asked();
      const aiEnabled = values.length > 1 ? values.shift() : values[0];
      return HttpResponse.json({ name: 'Team', role: 'MEMBER', aiEnabled });
    }),
  );
  return asked;
}

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useAiOffered', () => {
  it('asks an api without the field again until it says', async () => {
    const asked = answer(undefined, true);
    renderWithApi(<Probe />);
    await waitFor(() => {
      expect(asked).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('not offered')).toBeInTheDocument();

    await pass(AI_OFFER_UNKNOWN_INTERVAL_MS);
    expect(await screen.findByText('offered')).toBeInTheDocument();
    await pass(AI_OFFER_UNKNOWN_INTERVAL_MS * 3);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  // A second read would put the open page back to its loading state.
  it('does not ask again for a read that has failed when it mounts late', async () => {
    const asked = vi.fn();
    server.use(
      http.get('*/api/workspaces/:slug', () => {
        asked();
        return new HttpResponse(null, { status: 404 });
      }),
    );
    const queryClient = createQueryClient({ retry: false });
    await queryClient.query(getWorkspaceGetBySlugQueryOptions('team')).catch(() => undefined);
    renderWithApi(<Probe />, { queryClient });
    await pass(1000);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(screen.getByText('not offered')).toBeInTheDocument();
  });

  it.each([true, false])('does not poll once the api has said %s', async (aiEnabled) => {
    const asked = answer(aiEnabled);
    renderWithApi(<Probe />);
    await waitFor(() => {
      expect(asked).toHaveBeenCalledTimes(1);
    });
    await pass(AI_OFFER_UNKNOWN_INTERVAL_MS * 3);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(screen.getByText(aiEnabled ? 'offered' : 'not offered')).toBeInTheDocument();
  });
});
