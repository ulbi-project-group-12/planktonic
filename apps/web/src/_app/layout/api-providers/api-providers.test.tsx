import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { io } from 'socket.io-client';
import { afterEach, expect, it, vi } from 'vitest';
import { sessionStore } from '@/shared/api';
import { startApiMocks } from '@/shared/api-mocks';
import { renderWithIntl as render } from '@/shared/lib/testing';
import { ApiProviders } from './api-providers';

vi.mock('@/shared/api-mocks', () => ({ startApiMocks: vi.fn() }));
vi.mock('socket.io-client', () => {
  const emitter = () => ({ on: vi.fn(), off: vi.fn() });
  const socket = { ...emitter(), io: emitter(), connect: vi.fn(), disconnect: vi.fn() };
  return { io: vi.fn(() => socket) };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(startApiMocks).mockReset();
});

it('renders the page without starting mocks unless they are switched on in development', () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('NEXT_PUBLIC_API_MOCKING', 'true');
  const first = render(<ApiProviders>Page content</ApiProviders>);
  expect(screen.getByText('Page content')).toBeVisible();
  first.unmount();

  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXT_PUBLIC_API_MOCKING', '');
  render(<ApiProviders>Page content</ApiProviders>);
  expect(screen.getByText('Page content')).toBeVisible();
  expect(startApiMocks).not.toHaveBeenCalled();
});

it('waits for the mocks on every page, retries a failed startup and starts them once', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXT_PUBLIC_API_MOCKING', 'true');
  const start = vi.mocked(startApiMocks);
  start.mockRejectedValueOnce(new Error('Temporary registration failure')).mockResolvedValueOnce();
  const user = userEvent.setup();
  const app = render(<ApiProviders>Page content</ApiProviders>);

  expect(screen.queryByText('Page content')).not.toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not start API mocks.');
  await user.click(screen.getByRole('button', { name: 'Retry' }));

  expect(await screen.findByText('Page content')).toBeVisible();
  expect(start).toHaveBeenCalledTimes(2);

  app.rerender(<ApiProviders>Other page</ApiProviders>);
  expect(screen.getByText('Other page')).toBeVisible();
  expect(start).toHaveBeenCalledTimes(2);
});

it("opens the tab's socket after sign-in and closes it on sign-out (UL-184)", () => {
  render(<ApiProviders>Page content</ApiProviders>);
  // A guest has no socket at all.
  expect(io).not.toHaveBeenCalled();

  act(() => {
    sessionStore.setState({ accessToken: 'token', restoreStatus: 'done' });
  });
  expect(io).toHaveBeenCalledTimes(1);
  const socket = vi.mocked(io).mock.results[0]!.value as { connect: unknown; disconnect: unknown };
  expect(socket.connect).toHaveBeenCalledTimes(1);
  expect(socket.disconnect).not.toHaveBeenCalled();

  act(() => {
    sessionStore.setState({ accessToken: undefined });
  });
  expect(socket.disconnect).toHaveBeenCalledTimes(1);
});

it('opens no socket while the REST mocks stand in for the api', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXT_PUBLIC_API_MOCKING', 'true');
  vi.mocked(startApiMocks).mockResolvedValue();
  vi.mocked(io).mockClear();
  // A fresh module registry: the session binding above is per tab and already in place.
  vi.resetModules();
  const fresh = await import('./api-providers');
  const { sessionStore: freshSession } = await import('@/shared/api');
  render(<fresh.ApiProviders>Page content</fresh.ApiProviders>);
  expect(await screen.findByText('Page content')).toBeVisible();

  act(() => {
    freshSession.setState({ accessToken: 'token', restoreStatus: 'done' });
  });
  expect(io).not.toHaveBeenCalled();
});
