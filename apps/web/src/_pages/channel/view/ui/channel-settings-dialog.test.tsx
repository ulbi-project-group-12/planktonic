import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { type ComponentProps, useRef } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { ChannelSettingsDialog } from './channel-settings-dialog';
import type { DialogOpener } from './use-external-open';

const SLUG = 'chan-settings';

/** The dialog as the header uses it: with no button of its own, opened through `openRef`. */
function SettingsFromMenu(props: Omit<ComponentProps<typeof ChannelSettingsDialog>, 'openRef'>) {
  const openRef = useRef<DialogOpener | null>(null);
  return (
    <>
      <button type="button" onClick={(event) => openRef.current?.(event.currentTarget)}>
        Settings
      </button>
      <ChannelSettingsDialog {...props} openRef={openRef} />
    </>
  );
}
const KEY = 'WEB';

function postWorkspace(body: unknown): Promise<Response> {
  return fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postProject(body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function postChannel(body: Record<string, unknown>): Promise<{ id: string }> {
  const response = await fetch(
    `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new Error(`postChannel failed: ${String(response.status)} ${await response.text()}`);
  }
  return (await response.json()) as { id: string };
}

describe('ChannelSettingsDialog', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace({ name: 'Settings Team', slug: SLUG });
    await postProject({ name: 'Web Project', key: KEY });
  });

  it('opens with current values and refuses an empty name', async () => {
    const channel = await postChannel({ name: 'general', description: 'Description' });
    const user = userEvent.setup();
    renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'general', description: 'Description' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByRole('dialog', { name: 'Channel settings' })).toBeInTheDocument();

    const nameInput = screen.getByRole('textbox', { name: /Name/i });
    expect(nameInput).toHaveValue('general');
    expect(screen.getByRole('textbox', { name: /Description/i })).toHaveValue('Description');

    await user.clear(nameInput);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Enter a channel name')).toBeInTheDocument();
  });

  it('keeps what was typed and hides the rest while the channel is not confirmed (UL-1120)', async () => {
    const user = userEvent.setup();
    let patched = 0;
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/:id`, () => {
        patched += 1;
        return HttpResponse.json(null, { status: 503 });
      }),
    );
    const settings = (isWaiting: boolean) => (
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId="0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f"
        initialValues={{ name: 'general', description: 'Old description' }}
        isWaiting={isWaiting}
      />
    );
    const { rerender } = renderWithApi(settings(false));
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const name = await screen.findByRole('textbox', { name: /Name/i });
    const description = screen.getByRole('textbox', { name: /Description/i });
    await user.type(name, ' talk');

    rerender(settings(true));
    expect(name).toHaveValue('general talk');
    expect(name.closest('.invisible')).toBeNull();
    expect(description.closest('.invisible')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    // Enter sends a form past its disabled button.
    await user.type(name, '{Enter}');
    fireEvent.submit(name.closest('form')!);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(patched).toBe(0);
    // Typed back to what it was: it is still what the person is typing.
    await user.type(name, '{Backspace>5/}');
    expect(name).toHaveValue('general');
    expect(name.closest('.invisible')).toBeNull();
    const why = () => screen.getByText(/once the page has loaded again/);
    expect(why()).not.toHaveClass('invisible');
    await user.type(name, ' talk');

    rerender(settings(false));
    // The reason keeps its place: Save and Cancel do not move.
    expect(why()).toHaveClass('invisible');
    expect(description.closest('.invisible')).toBeNull();
    expect(name).toHaveValue('general talk');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('submits a PATCH and closes the dialog on success', async () => {
    const channel = await postChannel({ name: 'patch-me' });
    const user = userEvent.setup();
    renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'patch-me', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const nameInput = await screen.findByRole('textbox', { name: /Name/i });

    await user.clear(nameInput);
    await user.type(nameInput, 'new-name');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows a 409 conflict next to the name field', async () => {
    await postChannel({ name: 'taken' });
    const channel = await postChannel({ name: 'other' });
    const user = userEvent.setup();
    renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'other', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const nameInput = await screen.findByRole('textbox', { name: /Name/i });

    await user.clear(nameInput);
    await user.type(nameInput, 'taken');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(
      await screen.findByText('This name is already taken. Choose another one.'),
    ).toBeInTheDocument();
    expect(screen.queryByText("Couldn't save settings")).not.toBeInTheDocument();
  });

  function answer400(channelId: string, issues: unknown[]) {
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${channelId}`, () =>
        HttpResponse.json(
          {
            statusCode: 400,
            code: 'validation.failed',
            message: 'Validation failed',
            error: 'Bad Request',
            issues,
          },
          { status: 400 },
        ),
      ),
    );
  }

  it('shows a 400 field issue on the field only, without the general banner', async () => {
    const channel = await postChannel({ name: 'invalid' });
    const user = userEvent.setup();
    answer400(channel.id, [{ path: 'name', code: 'validation.required', message: 'Required' }]);
    renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'invalid', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Required field.')).toBeInTheDocument();
    expect(screen.queryByText("Couldn't save settings")).not.toBeInTheDocument();
  });

  it('keeps the general banner for a 400 without a field it can show', async () => {
    const channel = await postChannel({ name: 'unknown-field' });
    const user = userEvent.setup();
    answer400(channel.id, [{ path: 'archived', code: 'validation.invalid_value', message: 'No' }]);
    renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'unknown-field', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText("Couldn't save settings")).toBeInTheDocument();
  });

  it('archives the channel after confirmation', async () => {
    const channel = await postChannel({ name: 'archive-me' });
    const user = userEvent.setup();
    let archivedBody: unknown;
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${channel.id}`, async ({ request }) => {
        archivedBody = await request.json();
        return HttpResponse.json({
          id: channel.id,
          name: 'archive-me',
          description: '',
          type: 'PUBLIC',
          archivedAt: '2026-11-30T12:00:00.000Z',
        });
      }),
    );
    renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'archive-me', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await screen.findByRole('dialog', { name: 'Channel settings' });

    await user.click(screen.getByRole('button', { name: 'Archive channel' }));
    expect(await screen.findByText('Archive channel?')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Archive' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(archivedBody).toEqual({ archived: true });
  });

  it('keeps the saved values when reopened after a successful patch', async () => {
    const channel = await postChannel({ name: 'first' });
    const user = userEvent.setup();
    let patchBody: unknown;
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${channel.id}`, async ({ request }) => {
        patchBody = await request.json();
        const body = patchBody as { name?: string; description?: string };
        return HttpResponse.json({
          id: channel.id,
          name: body.name ?? 'first',
          description: body.description ?? '',
          type: 'PUBLIC',
          archivedAt: null,
        });
      }),
    );

    const { rerender } = renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'first', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const nameInput = await screen.findByRole('textbox', { name: /Name/i });
    await user.clear(nameInput);
    await user.type(nameInput, 'second');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(patchBody).toEqual({ name: 'second', description: '' });

    rerender(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'second', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const reopenedName = await screen.findByRole('textbox', { name: /Name/i });
    expect(reopenedName).toHaveValue('second');

    const descriptionInput = screen.getByRole('textbox', { name: /Description/i });
    await user.type(descriptionInput, 'description');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(patchBody).toEqual({ name: 'second', description: 'description' });
  });

  it('shows a forbidden banner and stops editing when the server answers 403', async () => {
    const channel = await postChannel({ name: 'forbidden' });
    const user = userEvent.setup();
    server.use(
      http.patch(`*/api/workspaces/${SLUG}/channels/${channel.id}`, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'channel.update_forbidden',
            message: 'Forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    renderWithApi(
      <SettingsFromMenu
        workspaceSlug={SLUG}
        channelId={channel.id}
        initialValues={{ name: 'forbidden', description: '' }}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText("You can't manage this channel")).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Name/i })).toBeInTheDocument();
  });
});
