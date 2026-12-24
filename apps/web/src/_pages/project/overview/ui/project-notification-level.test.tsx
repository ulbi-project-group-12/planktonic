import { onlineManager } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { getNotificationLevelGetQueryKey, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { ProjectNotificationLevel } from './project-notification-level';

const URL = '*/api/workspaces/alpha/projects/WEB/notification-level';
const TITLE = 'Notifications from the project’s channels';

let stored: string | undefined;
let sent: unknown[] = [];

const answer = () =>
  HttpResponse.json(
    stored ? { level: stored, source: 'PROJECT' } : { level: 'ALL', source: 'DEFAULT' },
  );

beforeEach(() => {
  stored = undefined;
  sent = [];
  server.use(
    http.get(URL, answer),
    http.put(URL, async ({ request }) => {
      const body = (await request.json()) as { level: string };
      sent.push(body);
      stored = body.level;
      return answer();
    }),
    http.delete(URL, () => {
      sent.push('DELETE');
      stored = undefined;
      return new HttpResponse(null, { status: 204 });
    }),
  );
});

// A toast outlives its test, so every failing one names its own project.
const render = (projectName = 'Website') =>
  renderWithApi(
    <>
      <ProjectNotificationLevel workspaceSlug="alpha" projectKey="WEB" projectName={projectName} />
      <Toaster />
    </>,
  );

const failure = (project: string) =>
  `Couldn’t save the notification setting of project “${project}”`;
const trigger = (level: string) => screen.findByRole('button', { name: `${TITLE}: ${level}` });
const option = (name: string) => screen.getByRole('menuitemradio', { name });

describe('ProjectNotificationLevel (UL-349)', () => {
  it('sets a level and goes back to the default', async () => {
    const user = userEvent.setup();
    render();

    const button = await trigger('All (default)');
    expect(button).toHaveAccessibleDescription(/without a setting of their own/);
    await user.click(button);
    expect(option('All (default)')).toBeChecked();
    expect(option('All')).not.toBeChecked();
    await user.click(option('Nothing'));

    await user.click(await trigger('Nothing'));
    expect(option('Nothing')).toBeChecked();
    await waitFor(() => {
      expect(option('All (default)')).not.toHaveAttribute('aria-disabled');
    });
    await user.click(option('All (default)'));

    expect(await trigger('All (default)')).toBeInTheDocument();
    await waitFor(() => {
      expect(sent).toEqual([{ level: 'NONE' }, 'DELETE']);
    });
  });

  it('works from the keyboard and keeps the focus on the control', async () => {
    const user = userEvent.setup();
    render();
    (await trigger('All (default)')).focus();

    // The option already chosen sends nothing.
    await user.keyboard('{Enter}{Enter}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await user.keyboard('{Enter}{ArrowDown}{ArrowDown}{Enter}');

    expect(await trigger('Mentions only')).toHaveFocus();
    await waitFor(() => {
      expect(sent).toEqual([{ level: 'MENTIONS' }]);
    });
  });

  it('shows the choice at once and allows no second one while it is being saved', async () => {
    server.use(
      http.put(URL, async () => {
        await delay('infinite');
      }),
    );
    const user = userEvent.setup();
    render();
    await user.click(await trigger('All (default)'));
    await user.click(option('Nothing'));

    await user.click(await trigger('Nothing'));
    expect(option('Mentions only')).toHaveAttribute('aria-disabled', 'true');
  });

  it.each(['refused', 'offline'])('takes the choice back and says so (%s)', async (why) => {
    stored = 'MENTIONS';
    server.use(http.put(URL, () => HttpResponse.json({}, { status: 500 })));
    const user = userEvent.setup();
    render(why);
    await user.click(await trigger('Mentions only'));
    // From here on only the rollback can bring the old level back.
    server.use(http.get(URL, () => HttpResponse.json({}, { status: 500 })));

    onlineManager.setOnline(why !== 'offline');
    try {
      await user.click(option('Nothing'));

      expect(await screen.findByText(failure(why))).toBeInTheDocument();
      expect(await trigger('Mentions only')).toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('keeps quiet about a failure that arrives after the session has ended', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered = false;
    server.use(
      http.put(URL, async () => {
        await held;
        answered = true;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const user = userEvent.setup();
    render('ended');
    await user.click(await trigger('All (default)'));
    await user.click(option('Nothing'));
    await trigger('Nothing');

    sessionStore.setState({ accessToken: 'token' });
    sessionStore.setState({ accessToken: undefined });
    release();
    await waitFor(() => {
      expect(answered).toBe(true);
    });
    await delay(50);

    expect(screen.queryByText(failure('ended'))).not.toBeInTheDocument();
  });

  it('forgets the cached level of the channels that follow a project, and only theirs', async () => {
    const user = userEvent.setup();
    const { queryClient } = render();
    const follows = getNotificationLevelGetQueryKey('follows');
    const own = getNotificationLevelGetQueryKey('own');
    queryClient.setQueryData(follows, { level: 'ALL', source: 'DEFAULT' });
    queryClient.setQueryData(own, { level: 'MENTIONS', source: 'CHANNEL' });

    await user.click(await trigger('All (default)'));
    await user.click(option('Nothing'));

    await waitFor(() => {
      expect(queryClient.getQueryData(follows)).toBeUndefined();
    });
    expect(queryClient.getQueryData(own)).toEqual({ level: 'MENTIONS', source: 'CHANNEL' });
  });

  it('drops the answer of a channel level that was being loaded meanwhile', async () => {
    const user = userEvent.setup();
    const { queryClient } = render();
    const queryKey = getNotificationLevelGetQueryKey('loading');
    queryClient.setQueryData(queryKey, { level: 'MENTIONS', source: 'CHANNEL' });
    let release: (level: unknown) => void = () => undefined;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    // The channel was just reset; this answer was read before the project changes.
    const loading = queryClient
      .query({ queryKey, queryFn: () => held, staleTime: 0 })
      .catch(() => undefined);

    await user.click(await trigger('All (default)'));
    await user.click(option('Nothing'));
    await waitFor(() => {
      expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    });
    release({ level: 'ALL', source: 'DEFAULT' });
    await loading;

    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
  });

  it('offers a retry when the level cannot be loaded', async () => {
    server.use(http.get(URL, () => HttpResponse.json({}, { status: 500 }), { once: true }));
    const user = userEvent.setup();
    render();

    await user.click(await trigger('Couldn’t load'));
    await user.click(screen.getByRole('menuitem', { name: 'Retry' }));

    expect(await trigger('All (default)')).toBeInTheDocument();
  });

  it('is out of reach, but keeps its place, for a session that may not read it', async () => {
    server.use(http.get(URL, () => HttpResponse.json({}, { status: 403 })));
    render();

    await waitFor(() => {
      expect(screen.getByText(TITLE).parentElement).toHaveClass('invisible');
    });
  });
});
