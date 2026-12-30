import { act, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { askCatchUp } from '@/entities/ai-request';
import { renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { AppShell } from './app-layout';

// What a browser does when the panel's code cannot be fetched: offline, or a deploy meanwhile.
vi.mock('@/widgets/ai-panel', () => {
  throw new Error('Failed to load chunk');
});

// What the App Router's bundle gets for `next/dynamic`: here a failed load is thrown into the page.
// Vitest resolves the Pages Router's version, which hides it.
vi.mock('next/dynamic', async () => {
  // CommonJS: the function is the `default` of what Node calls the default export.
  const loaded: unknown = await import('next/dist/shared/lib/app-dynamic');
  const { default: outer } = loaded as { default: { default?: unknown } };
  return { default: outer.default ?? outer };
});

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/workspaces/my-team',
  useRouter: () => ({ push: vi.fn() }),
  useParams: () => ({ workspaceSlug: 'my-team' }),
}));

describe('AppShell without the code of the AI panel', () => {
  it('keeps the page and the place of the button', async () => {
    renderWithApi(
      <AppShell aiPanel>
        <main>content</main>
        <Toaster />
      </AppShell>,
    );
    const slot = () => document.querySelector('[data-slot="ai-panel-slot"]');
    const whileLoading = slot();
    expect(whileLoading).toBeInTheDocument();

    // The place left by the failed load is a new element, so the wait ends only after the failure.
    await waitFor(() => {
      expect(slot()).not.toBe(whileLoading);
    });
    expect(slot()).toBeInTheDocument();
    expect(screen.getByText('content')).toBeInTheDocument();

    // "Catch me up" on a channel page does not end in silence.
    act(() => {
      const channelId = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
      askCatchUp({ workspaceSlug: 'my-team', channelId, afterSeq: '1', openedFrom: null });
    });
    expect(await screen.findByText('Couldn’t open the AI assistant')).toBeInTheDocument();
  });
});
