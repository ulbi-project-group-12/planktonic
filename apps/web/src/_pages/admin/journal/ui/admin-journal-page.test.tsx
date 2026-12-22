import type { ReactElement } from 'react';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminAudit200EntriesItem as AuditEntry } from '@/shared/api';
import { createAdminHandlers } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi, type RenderWithApiOptions } from '@/shared/lib/testing';
import { AdminJournalPage } from './admin-journal-page';
import { holdAnswer, leaveFromAnotherTab, startTestSession } from '@/shared/lib/testing';

const ADMIN_ID = '3f5f0f3e-9c4f-4a54-9b47-3f2c8c10b001';
const SUBJECT_ID = '7a1c6f3d-2b0e-4f3a-8d21-9e2c3a5b6d7e';
const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);
const BASE_TIME = 1_774_000_000_000;

let counter = 0;
const entry = (part: Partial<AuditEntry> = {}): AuditEntry => ({
  id: uuidv7(BASE_TIME - counter++),
  createdAt: new Date(BASE_TIME - counter).toISOString(),
  actorKind: 'USER',
  actorUserId: ADMIN_ID,
  subjectUserId: null,
  impersonationId: null,
  sessionId: '6c2f8b94-1d4a-4e5c-9a31-8b7d0c2f4a61',
  action: 'settings.update',
  targetType: 'setting',
  targetId: 'access.invite_ttl_hours',
  before: { overridden: false },
  after: { overridden: true, value: 48 },
  reason: null,
  requestId: null,
  ip: null,
  userAgent: null,
  meta: null,
  ...part,
});

const asAdmin = (audit: AuditEntry[] = []) => {
  counter = 0;
  server.use(...createAdminHandlers({ role: 'platform_admin', modeUntil: inAnHour(), audit }));
};

const renderPage = (ui: ReactElement = <AdminJournalPage />, options: RenderWithApiOptions = {}) =>
  renderWithApi(ui, { locale: 'en', ...options });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AdminJournalPage', () => {
  it('renders seeded journal rows', async () => {
    asAdmin([entry({ reason: 'Datacenter maintenance' })]);
    renderPage();
    expect(await screen.findByText('settings.update')).toBeInTheDocument();
    expect(screen.getByText('setting:access.invite_ttl_hours')).toBeInTheDocument();
    expect(screen.getByText('Datacenter maintenance')).toBeInTheDocument();
  });

  it('shows the empty state when nothing matches', async () => {
    asAdmin();
    renderPage();
    expect(await screen.findByText('No journal records match the filters.')).toBeInTheDocument();
  });

  it('shows an error alert when loading fails', async () => {
    server.use(
      http.get('*/api/admin/audit', () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    renderPage();
    expect(await screen.findByText('Could not load the journal')).toBeInTheDocument();
  });

  it('sends the filters to the api on Apply', async () => {
    asAdmin();
    let seen = '';
    server.use(
      http.get('*/api/admin/audit', ({ request }) => {
        seen = request.url;
        return HttpResponse.json({ entries: [], nextCursor: null });
      }),
    );
    renderPage();
    await screen.findByText('No journal records match the filters.');

    await userEvent.type(screen.getByLabelText('Action'), 'admin_mode.*');
    await userEvent.type(screen.getByLabelText('Object type'), 'setting');
    await userEvent.type(screen.getByLabelText('Object id'), 'files.max_size_mb');
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => {
      expect(seen).toContain('action=admin_mode');
    });
    const params = new URL(seen).searchParams;
    expect(params.get('action')).toBe('admin_mode.*');
    expect(params.get('targetType')).toBe('setting');
    expect(params.get('targetId')).toBe('files.max_size_mb');
  });

  it('rejects a bad actor id on the client', async () => {
    asAdmin();
    renderPage();
    await screen.findByText('No journal records match the filters.');
    await userEvent.type(screen.getByLabelText('Actor (user id)'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Enter a user id (UUID).')).toBeInTheDocument();
  });

  it('loads the next page with the nextCursor as before', async () => {
    asAdmin();
    const first = entry({ action: 'admin_mode.enter', targetType: 'session' });
    const second = entry({ action: 'admin_mode.exit', targetType: 'session' });
    const calls: string[] = [];
    server.use(
      http.get('*/api/admin/audit', ({ request }) => {
        const before = new URL(request.url).searchParams.get('before');
        calls.push(before ?? '∅');
        return HttpResponse.json(
          before === null
            ? { entries: [first], nextCursor: second.id }
            : { entries: [second], nextCursor: null },
        );
      }),
    );
    renderPage();
    await screen.findByText('admin_mode.enter');
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText('admin_mode.exit');
    expect(calls).toEqual(['∅', second.id]);
  });

  it('exports the filtered journal as a CSV download', async () => {
    asAdmin();
    const realCreate = URL.createObjectURL;
    const realRevoke = URL.revokeObjectURL;
    const createUrl = vi.fn(() => 'blob:audit');
    URL.createObjectURL = createUrl;
    const revokeUrl = vi.fn();
    URL.revokeObjectURL = revokeUrl;
    const clicks = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderPage();
    await screen.findByText('No journal records match the filters.');
    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));

    await waitFor(() => {
      expect(clicks).toHaveBeenCalled();
    });
    expect(createUrl).toHaveBeenCalled();
    // Revoked only after the click has started the download.
    await waitFor(() => {
      expect(revokeUrl).toHaveBeenCalledWith('blob:audit');
    });
    URL.createObjectURL = realCreate;
    URL.revokeObjectURL = realRevoke;
  });

  it('waits longer for a big export than for an ordinary request (UL-827)', async () => {
    asAdmin();
    renderPage();
    await screen.findByText('No journal records match the filters.');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const requested = vi.fn();
      server.use(
        http.post('/api/admin/audit/export', () => {
          requested();
          return new Promise<never>(() => undefined);
        }),
      );
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.click(screen.getByRole('button', { name: 'Export CSV' }));
      await waitFor(() => {
        expect(requested).toHaveBeenCalled();
      });

      await act(() => vi.advanceTimersByTimeAsync(110_000));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(await screen.findByRole('alert')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a value from a settings row via the reason modal', async () => {
    const row = entry({ reason: 'original change' });
    asAdmin([row]);
    renderPage();
    await screen.findByText('settings.update');

    await userEvent.click(screen.getByRole('button', { name: 'Row actions' }));
    await userEvent.click(await screen.findByText('Restore value'));

    const dialog = await screen.findByRole('dialog');
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Reason/ }),
      'Rollback the change',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const journal = (await (await fetch('/api/admin/audit?action=settings.restore')).json()) as {
      entries: { action: string; reason: string | null; meta: unknown }[];
    };
    expect(journal.entries[0]?.reason).toBe('Rollback the change');
    expect(journal.entries[0]?.meta).toMatchObject({ fromAuditId: row.id });
  });

  it('offers no actions menu on a non-restorable row', async () => {
    asAdmin([entry({ action: 'admin_mode.enter', targetType: 'session', targetId: 'x' })]);
    renderPage();
    await screen.findByText('admin_mode.enter');
    expect(screen.queryByRole('button', { name: 'Row actions' })).not.toBeInTheDocument();
  });

  it('groups the records of one impersonation session under a header', async () => {
    const impersonationId = uuidv7(BASE_TIME - 10);
    asAdmin([
      entry({
        action: 'impersonation.end',
        targetType: 'impersonation',
        targetId: impersonationId,
        impersonationId,
        subjectUserId: SUBJECT_ID,
      }),
      entry({
        action: 'settings.update',
        impersonationId,
        subjectUserId: SUBJECT_ID,
      }),
      entry({
        action: 'impersonation.start',
        targetType: 'impersonation',
        targetId: impersonationId,
        impersonationId,
        subjectUserId: SUBJECT_ID,
      }),
    ]);
    renderPage();
    expect(
      await screen.findByText(`Impersonation ${impersonationId.slice(0, 8)}`),
    ).toBeInTheDocument();
    expect(screen.getByText(/3 records/)).toBeInTheDocument();
    expect(screen.getByText(/ · since /)).toBeInTheDocument();
  });

  it('does not call a later record the start of a session it has not loaded', async () => {
    const impersonationId = uuidv7(BASE_TIME - 10);
    asAdmin([
      entry({
        action: 'impersonation.end',
        actorKind: 'SYSTEM',
        actorUserId: null,
        targetType: 'impersonation',
        targetId: impersonationId,
        impersonationId,
        subjectUserId: SUBJECT_ID,
      }),
    ]);
    renderPage();
    expect(await screen.findByText(/ · shown from /)).toBeInTheDocument();
    expect(screen.queryByText(/ · since /)).not.toBeInTheDocument();
  });

  it('expands a row to show before/after details', async () => {
    asAdmin([entry()]);
    renderPage();
    await screen.findByText('settings.update');
    await userEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(await screen.findByText('Before')).toBeInTheDocument();
    expect(screen.getByText('After')).toBeInTheDocument();
    expect(screen.getByText(/"value": 48/)).toBeInTheDocument();
  });
});

describe('an export answered after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('saves no file %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    asAdmin([entry()]);
    const saved = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    const held = holdAnswer(() => HttpResponse.json({ csv: 'a,b', filename: 'audit.csv' }));
    server.use(http.post('*/api/admin/audit/export', held.handler));
    const { queryClient } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /CSV/ }));
    await held.asked;

    await leaveFromAnotherTab({ nextUserSignsIn });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(saved).not.toHaveBeenCalled();
  });
});
