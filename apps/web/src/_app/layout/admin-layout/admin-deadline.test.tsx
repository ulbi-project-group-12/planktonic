import { act, fireEvent, screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAdminHidden } from '@/entities/platform-admin';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { AdminAccess } from './admin-access';

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/users',
  useRouter: () => ({ push: vi.fn() }),
}));

/** What the api answers to the probe: an open mode, a 5xx, or nothing at all. */
let api: 'open' | 'down' | 'silent';
let probes: number;
let deadline: string;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api = 'open';
  probes = 0;
  deadline = new Date(Date.now() + 10_000).toISOString();
  server.use(
    http.get('*/api/admin/mode', async () => {
      probes += 1;
      if (api === 'silent') await new Promise(() => undefined);
      if (api === 'down') return new HttpResponse(null, { status: 500 });
      return HttpResponse.json({ active: true, expiresAt: deadline });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
});

/** Second by second: React schedules the next timer only after it has rendered. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
    });
  }
}

async function openAndType() {
  renderWithApi(
    <AdminAccess>
      <p>anna@example.com</p>
      <input aria-label="Filter" />
    </AdminAccess>,
  );
  fireEvent.change(await screen.findByRole('textbox', { name: 'Filter' }), {
    target: { value: 'typed' },
  });
}

const name = () => screen.getByText('anna@example.com');

describe('an admin page at the end of the mode', () => {
  it.each(['down', 'silent'] as const)('hides what it shows while the api is %s', async (state) => {
    await openAndType();

    api = state;
    await pass(15_000);

    expect(name()).not.toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Filter' })).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Admin Mode time is over');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  it('comes back as it was once a probe succeeds, asked again by itself', async () => {
    await openAndType();
    api = 'down';
    await pass(15_000);
    expect(name()).not.toBeVisible();

    api = 'open';
    await pass(6_000);

    expect(name()).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Filter' })).toHaveValue('typed');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('asks at once on Retry', async () => {
    await openAndType();
    api = 'down';
    await pass(16_000);
    api = 'open';
    const before = probes;

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await pass(500);

    expect(probes).toBe(before + 1);
    expect(name()).toBeVisible();
  });

  it('never blinks while a browser clock ahead of the api keeps being told "open"', async () => {
    deadline = new Date(Date.now() - 60_000).toISOString();
    await openAndType();

    for (let second = 0; second < 30; second += 1) {
      await pass(1_000);
      expect(name()).toBeVisible();
    }

    expect(screen.getByRole('textbox', { name: 'Filter' })).toHaveValue('typed');
    expect(probes).toBeLessThan(10);
  });

  it('hides at once on an error after the deadline, without the wait for an answer', async () => {
    deadline = new Date(Date.now() - 60_000).toISOString();
    await openAndType();

    api = 'down';
    await pass(6_000);

    expect(name()).not.toBeVisible();
  });

  it.each([
    ['gives the focus back to the field that had it', false],
    ['leaves the focus where it was moved meanwhile', true],
  ])('%s', async (_name, moved) => {
    await openAndType();
    const field = screen.getByRole('textbox', { name: 'Filter' });
    field.focus();
    api = 'down';
    await pass(15_000);
    // A browser takes the focus off what is no longer displayed; jsdom does not.
    field.blur();
    const retry = screen.getByRole('button', { name: 'Retry' });
    const elsewhere = screen.getAllByRole('tab')[0]!;
    (moved ? elsewhere : retry).focus();

    api = 'open';
    await pass(6_000);

    expect(moved ? elsewhere : field).toHaveFocus();
  });

  it('tells its content that it is hidden, so that windows close too', async () => {
    function Told() {
      return <p>{useAdminHidden() ? 'told: hidden' : 'told: shown'}</p>;
    }
    renderWithApi(
      <AdminAccess>
        <Told />
      </AdminAccess>,
    );
    await screen.findByText('told: shown');

    api = 'down';
    await pass(15_000);

    expect(screen.getByText('told: hidden')).toBeInTheDocument();
  });

  it('hides again when the api stops answering after the deadline', async () => {
    deadline = new Date(Date.now() - 60_000).toISOString();
    await openAndType();
    await pass(6_000);

    api = 'silent';
    await pass(15_000);

    expect(name()).not.toBeVisible();
  });
});
