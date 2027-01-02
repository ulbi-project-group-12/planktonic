import type {
  UpdateWorkspaceAiSettingsRequest,
  WorkspaceAiSettingsResponse,
  WorkspaceAiProvider,
} from '@app/contracts';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getWorkspaceAiSettingsGetQueryKey,
  getWorkspaceGetBySlugQueryKey,
  sessionStore,
} from '@/shared/api';
import { aiProviderMock, aiSettingsMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
import workspaceMessages from '../../../../../messages/en/workspace.json';
import { WorkspaceAiSection } from './workspace-ai-section';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const SLUG = 'ai-team';
const WORKSPACE_URL = `*/api/workspaces/${SLUG}`;
const messages = workspaceMessages.aiModel;
const SETTINGS_URL = `*/api/workspaces/${SLUG}/ai-settings`;
/** Made up: no secret scanner takes it for a real one. */
const TYPED_KEY = 'test-key-not-real-0000';
const VERSION = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NEXT_VERSION = VERSION(2);

const coded = (status: number, code: string, extra: object = {}) =>
  HttpResponse.json({ statusCode: status, code, message: code, ...extra }, { status });

interface Server {
  own: WorkspaceAiProvider | null;
  available: boolean;
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
  reads: number;
  saves: UpdateWorkspaceAiSettingsRequest[];
  checks: number;
  removals: number;
}

function serve(initial: Partial<Pick<Server, 'own' | 'available' | 'role'>> = {}): Server {
  const state: Server = {
    own: null,
    available: true,
    role: 'OWNER',
    reads: 0,
    saves: [],
    checks: 0,
    removals: 0,
    ...initial,
  };
  server.use(
    http.get(WORKSPACE_URL, () =>
      HttpResponse.json({
        id: 'ws-1',
        name: 'Team',
        slug: SLUG,
        role: state.role,
        canCreateProject: true,
      }),
    ),
    http.get(SETTINGS_URL, () => {
      state.reads += 1;
      return HttpResponse.json(aiSettingsMock(state.own, state.available));
    }),
    http.put(SETTINGS_URL, async ({ request }) => {
      const body = (await request.json()) as UpdateWorkspaceAiSettingsRequest;
      state.saves.push(body);
      const { apiKey, baseUrl, chatModel, enabled, dailyTokenBudget, rpmLimit } = body;
      state.own = aiProviderMock({
        baseUrl,
        chatModel,
        enabled,
        dailyTokenBudget,
        rpmLimit,
        apiKeyLast4: apiKey ? apiKey.slice(-4) : (state.own?.apiKeyLast4 ?? null),
        version: NEXT_VERSION,
      });
      return HttpResponse.json(aiSettingsMock(state.own, state.available));
    }),
    http.post(`${SETTINGS_URL}/test`, () => {
      state.checks += 1;
      return HttpResponse.json({ error: null });
    }),
    http.delete(SETTINGS_URL, () => {
      state.removals += 1;
      state.own = null;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return state;
}

function show(locale: 'en' | 'ru' = 'en') {
  const user = userEvent.setup();
  return {
    user,
    ...renderWithApi(<WorkspaceAiSection workspaceSlug={SLUG} />, { locale }),
  };
}

const address = () => screen.getByLabelText('API address');
const model = () => screen.getByLabelText('Chat model');
const keyField = () => screen.getByLabelText<HTMLInputElement>('Access key');
const save = () => screen.getByRole('button', { name: 'Save' });
const check = () => screen.getByRole('button', { name: 'Check connection' });
const disconnect = () => screen.getByRole('button', { name: 'Disconnect' });
const enable = () => screen.getByRole('switch', { name: 'Use own model' });
const result = () => screen.getByTestId('ai-check-result');
const shown = () => screen.findByLabelText('API address');

/** Whether the key is anywhere it must not stay. */
function keyTraces(queryClient: ReturnType<typeof show>['queryClient']) {
  const cached = JSON.stringify([
    queryClient
      .getQueryCache()
      .getAll()
      .map((query) => [query.queryKey, query.state.data]),
    queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state.variables),
  ]);
  const fields = [...document.querySelectorAll('input')].map((input) => input.value).join(' ');
  return [
    cached,
    fields,
    document.body.innerHTML,
    window.location.href,
    JSON.stringify(localStorage),
  ].map((place) => place.includes(TYPED_KEY));
}
const NOWHERE = [false, false, false, false, false];

// Radix measures the switch.
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStore.setState({ accessToken: undefined });
  vi.mocked(toast).mockClear();
});

describe('WorkspaceAiSection (UL-538)', () => {
  it('shows a member no section and sends no request for it', async () => {
    const state = serve({ role: 'MEMBER' });
    const { queryClient, container } = show();
    await waitFor(() => {
      expect(queryClient.getQueryData(getWorkspaceGetBySlugQueryKey(SLUG))).toBeDefined();
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(container).toBeEmptyDOMElement();
    expect(state.reads).toBe(0);
  });

  it('says the shared model answers and what an own one means, before it is switched on', async () => {
    serve({ role: 'ADMIN' });
    show();
    await shown();
    expect(screen.getByRole('heading', { name: 'AI model' })).toBeVisible();
    expect(screen.getByTestId('ai-current')).toHaveTextContent('the shared model of this server');
    expect(screen.getByText(/limits of the shared model are for the whole server/i)).toBeVisible();
    expect(screen.getByText(/go to the provider you choose/i)).toBeVisible();
    expect(screen.getByText(/search still uses the shared embedding model/i)).toBeVisible();
    expect(screen.getByText(/ZDR only/)).toBeVisible();
    expect(address()).toHaveValue('https://api.openai.com/v1');
    expect(keyField()).toHaveValue('');
    expect(keyField()).toHaveAttribute('type', 'password');
    expect(keyField()).toHaveAttribute('autocomplete', 'new-password');
    // Save, check, switch on: nothing is stored to switch on or to check.
    expect(enable()).toBeDisabled();
    expect(check()).toBeDisabled();
    expect(disconnect()).toBeDisabled();
    expect(save()).toBeDisabled();
  });

  it('does not send a first save without a key', async () => {
    const state = serve();
    const { user } = show();
    await shown();
    await user.type(model(), 'example-chat');
    await user.click(save());
    expect(await screen.findByText('Enter the access key')).toBeVisible();
    expect(keyField()).toHaveAttribute('aria-invalid', 'true');
    expect(state.saves).toHaveLength(0);
  });

  it('checks the fields before a save', async () => {
    const state = serve();
    const { user } = show();
    await shown();
    await user.clear(address());
    await user.type(keyField(), 'with space');
    await user.type(screen.getByLabelText('Daily token budget (optional)'), '1.5');
    await user.type(screen.getByLabelText('Requests per minute (optional)'), '0');
    await user.click(save());
    expect(await screen.findByText('Enter the address')).toBeVisible();
    expect(screen.getByText('Enter the model name')).toBeVisible();
    expect(screen.getByText('A key has no spaces and only Latin characters')).toBeVisible();
    expect(screen.getByText('A whole number from 1 to 1,000,000,000')).toBeVisible();
    expect(screen.getByText('A whole number from 1 to 100,000')).toBeVisible();
    expect(state.saves).toHaveLength(0);
  });

  it('sends the typed key once and keeps it nowhere afterwards', async () => {
    const state = serve();
    const { user, queryClient } = show();
    await shown();
    await user.type(model(), 'example-chat');
    await user.type(keyField(), TYPED_KEY);
    await user.type(screen.getByLabelText('Daily token budget (optional)'), '5000');
    await user.click(save());

    await waitFor(() => {
      expect(toast).toHaveBeenCalledExactlyOnceWith({ palette: 'success', title: 'Saved' });
    });
    expect(state.saves).toEqual([
      {
        baseUrl: 'https://api.openai.com/v1',
        chatModel: 'example-chat',
        apiKey: TYPED_KEY,
        enabled: false,
        dailyTokenBudget: 5000,
        rpmLimit: null,
        base: null,
      },
    ]);
    expect(keyField()).toHaveValue('');
    expect(keyTraces(queryClient)).toEqual(NOWHERE);
    expect(screen.getByText(/••••0000/)).toBeVisible();
    // The next step of save, check, switch on.
    await waitFor(() => {
      expect(check()).toHaveFocus();
    });
    expect(enable()).toBeEnabled();
    expect(disconnect()).toBeEnabled();
  });

  it('keeps the stored key on an edit: the field is empty and nothing of it is sent', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user } = show();
    await shown();
    expect(keyField()).toHaveValue('');
    expect(screen.getByText(/Saved key: ••••wxyz/)).toBeVisible();
    await user.click(enable());
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    expect(state.saves[0]).not.toHaveProperty('apiKey');
    expect(state.saves[0]).toMatchObject({
      enabled: true,
      base: '00000000-0000-4000-8000-000000000001',
    });
    await waitFor(() => {
      expect(screen.getByTestId('ai-current')).toHaveTextContent('your own model');
    });
  });

  it('shows the api refusal of a field next to it and keeps what was typed', async () => {
    serve({ own: aiProviderMock() });
    server.use(
      http.put(SETTINGS_URL, () =>
        coded(400, 'validation.failed', {
          issues: [
            { path: 'apiKey', code: 'ai.provider_key_required', message: 'x' },
            { path: 'baseUrl', code: 'ai.provider_url_not_allowed', message: 'x' },
          ],
        }),
      ),
    );
    const { user } = show();
    await shown();
    await user.clear(address());
    await user.type(address(), 'https://other.example.com/v1');
    await user.click(save());
    expect(await screen.findByText(/Enter the access key again/)).toBeVisible();
    expect(screen.getByText(/This address is not allowed/)).toBeVisible();
    expect(address()).toHaveValue('https://other.example.com/v1');
    expect(address()).toHaveAttribute('aria-invalid', 'true');
    expect(keyField()).toHaveAttribute('aria-invalid', 'true');
  });

  it('reads again after a conflict, says so and keeps what was typed but the key', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user } = show();
    await shown();
    await user.clear(model());
    await user.type(model(), 'my-model');
    await user.type(keyField(), TYPED_KEY);
    state.own = aiProviderMock({ version: NEXT_VERSION, baseUrl: 'https://theirs.example.com/v1' });
    server.use(http.put(SETTINGS_URL, () => coded(409, 'request.conflict'), { once: true }));
    await user.click(save());

    expect(await screen.findByRole('alert')).toHaveTextContent('changed meanwhile');
    await waitFor(() => {
      expect(address()).toHaveValue('https://theirs.example.com/v1');
    });
    expect(model()).toHaveValue('my-model');
    expect(keyField()).toHaveValue('');
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    expect(state.saves[0]).toMatchObject({ base: NEXT_VERSION, chatModel: 'my-model' });
  });

  it('keeps the base of the version the edit began on', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user, queryClient } = show();
    await shown();
    await user.clear(model());
    await user.type(model(), 'my-model');
    state.own = aiProviderMock({ version: NEXT_VERSION });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: getWorkspaceAiSettingsGetQueryKey(SLUG) }),
    );
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    expect(state.saves[0]).toMatchObject({ base: '00000000-0000-4000-8000-000000000001' });
  });

  it('takes the version on screen again once a typed key is erased', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user, queryClient } = show();
    await shown();
    await user.type(keyField(), 'a');
    await user.type(keyField(), '{Backspace}');
    state.own = aiProviderMock({ version: NEXT_VERSION });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: getWorkspaceAiSettingsGetQueryKey(SLUG) }),
    );
    await user.type(model(), '-2');
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    expect(state.saves[0]).toMatchObject({ base: NEXT_VERSION });
  });

  it('puts nothing back into the cache when the section has gone during a save', async () => {
    const state = serve({ own: aiProviderMock() });
    const held = holdAnswer(() => HttpResponse.json(aiSettingsMock(aiProviderMock())));
    server.use(http.put(SETTINGS_URL, held.handler));
    const { user, queryClient } = show();
    await shown();
    await user.click(enable());
    await user.click(save());
    await held.asked;
    state.role = 'MEMBER';
    await act(() =>
      queryClient.invalidateQueries({ queryKey: getWorkspaceGetBySlugQueryKey(SLUG) }),
    );
    await waitFor(() => {
      expect(
        queryClient.getQueryCache().find({ queryKey: getWorkspaceAiSettingsGetQueryKey(SLUG) }),
      ).toBeUndefined();
    });
    held.answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(queryClient.getQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG))).toBeUndefined();
  });

  it.each(['save', 'disconnect'] as const)(
    'writes nothing from a form that has gone, and reads again after its late %s',
    async (change) => {
      const state = serve({ own: aiProviderMock() });
      const held = holdAnswer(() =>
        change === 'save'
          ? HttpResponse.json(aiSettingsMock(aiProviderMock({ chatModel: 'late' })))
          : new HttpResponse(null, { status: 204 }),
      );
      server.use(http[change === 'save' ? 'put' : 'delete'](SETTINGS_URL, held.handler));
      const { user, queryClient, rerender } = show();
      await shown();
      if (change === 'save') {
        await user.click(enable());
        await user.click(save());
      } else {
        await user.click(disconnect());
        await user.click(
          within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
        );
      }
      await held.asked;
      // The page is left and opened again, where newer settings are read.
      state.own = aiProviderMock({ version: VERSION(3), chatModel: 'newer' });
      rerender(<WorkspaceAiSection key="again" workspaceSlug={SLUG} />);
      await reread(queryClient);
      await waitFor(() => {
        expect(model()).toHaveValue('newer');
      });
      const reads = state.reads;
      held.answer();
      await waitFor(() => {
        expect(state.reads).toBeGreaterThan(reads);
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(model()).toHaveValue('newer');
      expect(queryClient.getQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG))).toMatchObject({
        own: { chatModel: 'newer' },
      });
    },
  );

  it.each([
    ['a model edit', false, false],
    ['a typed key', true, false],
    ['a model edit after a failed first read', false, true],
    ['a typed key after a failed first read', true, true],
  ] as const)(
    'bases %s on the version stored by a save whose answer was lost',
    async (_, isKey, isUnread) => {
      const state = serve({ own: aiProviderMock() });
      let isLost = false;
      server.use(
        http.put(
          SETTINGS_URL,
          async ({ request }) => {
            const body = (await request.json()) as UpdateWorkspaceAiSettingsRequest;
            state.saves.push(body);
            state.own = aiProviderMock({ chatModel: body.chatModel, version: NEXT_VERSION });
            isLost = true;
            return HttpResponse.error();
          },
          { once: true },
        ),
      );
      const { user, queryClient } = show();
      await shown();
      if (isUnread) {
        server.use(http.get(SETTINGS_URL, () => coded(500, 'server.internal'), { once: true }));
      }
      await user.clear(model());
      await user.type(model(), 'mine');
      await user.click(save());
      await screen.findByText(/No clear answer from the server/);
      expect(isLost).toBe(true);
      await reread(queryClient);
      await waitFor(() => {
        expect(save()).toBeDisabled();
      });
      if (isKey) await user.type(keyField(), TYPED_KEY);
      else await user.type(model(), '-more');
      await user.click(save());
      await waitFor(() => {
        expect(state.saves).toHaveLength(2);
      });
      expect(state.saves[1]).toMatchObject({ base: NEXT_VERSION });
    },
  );

  /** A change whose answer is held while the server and the cache move on. */
  async function heldChange(change: 'save' | 'disconnect') {
    const state = serve({ own: aiProviderMock() });
    const held = holdAnswer(() =>
      change === 'save'
        ? HttpResponse.json(aiSettingsMock(aiProviderMock({ version: NEXT_VERSION })))
        : new HttpResponse(null, { status: 204 }),
    );
    server.use(http[change === 'save' ? 'put' : 'delete'](SETTINGS_URL, held.handler));
    const page = show();
    await shown();
    if (change === 'save') {
      await page.user.click(enable());
      await page.user.click(save());
    } else {
      await page.user.click(disconnect());
      await page.user.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
      );
    }
    await held.asked;
    const cached = () =>
      page.queryClient.getQueryData<WorkspaceAiSettingsResponse>(
        getWorkspaceAiSettingsGetQueryKey(SLUG),
      )?.own;
    const answer = async () => {
      held.answer();
      await waitFor(() => {
        expect(toast).toHaveBeenCalled();
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    };
    return { ...page, state, cached, answer };
  }

  it.each(['save', 'disconnect'] as const)(
    'does not put a late %s answer over settings read since it was sent',
    async (change) => {
      vi.mocked(toast).mockClear();
      const { state, queryClient, cached, answer } = await heldChange(change);
      state.own = aiProviderMock({ version: VERSION(3), chatModel: 'newer' });
      await reread(queryClient);
      // Nor is the answer written for the moment until the next read, which may fail.
      server.use(http.get(SETTINGS_URL, () => coded(500, 'server.internal')));
      await answer();
      expect(cached()).toMatchObject({ chatModel: 'newer' });
      expect(model()).toHaveValue('newer');
    },
  );

  it('keeps its own save when what was read since it was sent is older, and cannot reread', async () => {
    vi.mocked(toast).mockClear();
    const { user, state, queryClient, cached, answer } = await heldChange('save');
    await reread(queryClient);
    server.use(http.get(SETTINGS_URL, () => coded(500, 'server.internal')));
    await answer();
    expect(cached()).toMatchObject({ version: NEXT_VERSION });
    // The next edit is based on the own save, which must not look like a colleague's.
    server.use(
      http.put(SETTINGS_URL, async ({ request }) => {
        state.saves.push((await request.json()) as UpdateWorkspaceAiSettingsRequest);
        return coded(500, 'server.internal');
      }),
    );
    await user.type(model(), '-more');
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    expect(state.saves[0]).toMatchObject({ base: NEXT_VERSION });
  });

  it('reads again when a late answer gives up a read that was on its way', async () => {
    vi.mocked(toast).mockClear();
    const { state, queryClient, answer } = await heldChange('save');
    state.own = aiProviderMock({ version: VERSION(3), chatModel: 'newer' });
    const read = holdAnswer(() => HttpResponse.json(aiSettingsMock(state.own)));
    server.use(http.get(SETTINGS_URL, read.handler, { once: true }));
    void queryClient.invalidateQueries({ queryKey: getWorkspaceAiSettingsGetQueryKey(SLUG) });
    await read.asked;
    await answer();
    await waitFor(() => {
      expect(model()).toHaveValue('newer');
    });
    read.answer();
  });

  /** A first save whose answer is held: it replaces nothing, as no own model is connected. */
  async function heldFirstSave() {
    vi.mocked(toast).mockClear();
    const state = serve();
    const saved = aiProviderMock({ version: NEXT_VERSION, chatModel: 'first' });
    const held = holdAnswer(() => HttpResponse.json(aiSettingsMock(saved)));
    server.use(http.put(SETTINGS_URL, held.handler));
    const { user, queryClient } = show();
    await shown();
    await user.clear(address());
    await user.type(address(), saved.baseUrl);
    await user.clear(model());
    await user.type(model(), 'first');
    await user.type(keyField(), TYPED_KEY);
    await user.click(save());
    await held.asked;
    // Read since the save was sent, and still without an own model.
    await reread(queryClient);
    const answer = async () => {
      held.answer();
      await waitFor(() => {
        expect(toast).toHaveBeenCalled();
      });
    };
    const cached = () =>
      queryClient.getQueryData<WorkspaceAiSettingsResponse>(getWorkspaceAiSettingsGetQueryKey(SLUG))
        ?.own;
    return { state, saved, answer, cached };
  }

  it('reads again after a late answer of a first save that it does not write', async () => {
    const { state, saved, answer, cached } = await heldFirstSave();
    state.own = saved;
    const before = state.reads;
    await answer();
    await waitFor(() => {
      expect(cached()).toMatchObject({ version: NEXT_VERSION });
    });
    expect(state.reads).toBe(before + 1);
    expect(model()).toHaveValue('first');
  });

  it('does not show a first save that somebody has disconnected before its answer came', async () => {
    const { answer, cached } = await heldFirstSave();
    server.use(http.get(SETTINGS_URL, () => coded(500, 'server.internal')));
    await answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(cached()).toBeNull();
    expect(disconnect()).toBeDisabled();
  });

  const gateway = (status: number) => () =>
    new HttpResponse('<html>Bad gateway</html>', {
      status,
      headers: { 'content-type': 'text/html' },
    });

  it.each([
    ['502', gateway(502), true],
    ['504', gateway(504), false],
    ['500 of the api', () => coded(500, 'server.internal'), true],
  ] as const)(
    'takes a save answered by a %s as unclear and reads again',
    async (_, response, isApplied) => {
      const state = serve({ own: aiProviderMock() });
      server.use(
        http.put(SETTINGS_URL, () => {
          if (isApplied) state.own = aiProviderMock({ version: NEXT_VERSION, chatModel: 'mine' });
          return response();
        }),
      );
      const { user } = show();
      await shown();
      await user.clear(model());
      await user.type(model(), 'mine');
      await user.type(keyField(), TYPED_KEY);
      const before = state.reads;
      await user.click(save());
      expect(await screen.findByText(/may have been saved/)).toBeVisible();
      await waitFor(() => {
        expect(state.reads).toBeGreaterThan(before);
      });
      expect(keyField()).toHaveValue(TYPED_KEY);
    },
  );

  it.each([
    ['502', true],
    ['504', false],
  ] as const)(
    'takes a disconnect answered by a %s as unclear and reads again',
    async (status, isApplied) => {
      const state = serve({ own: aiProviderMock() });
      server.use(
        http.delete(SETTINGS_URL, () => {
          if (isApplied) state.own = null;
          return gateway(Number(status))();
        }),
      );
      const { user } = show();
      await shown();
      const before = state.reads;
      await user.click(disconnect());
      await user.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
      );
      expect(
        await screen.findByText(new RegExp(messages.removeUnknown.slice(0, 20))),
      ).toBeVisible();
      await waitFor(() => {
        expect(state.reads).toBeGreaterThan(before);
      });
    },
  );

  it('hides the settings on the refusal of a check that a save has outdated', async () => {
    serve({ own: aiProviderMock() });
    const held = holdAnswer(() => coded(403, 'workspace.forbidden'));
    server.use(http.post(`${SETTINGS_URL}/test`, held.handler));
    const { user } = show();
    await shown();
    await user.click(check());
    await held.asked;
    await user.click(enable());
    await user.click(save());
    await waitFor(() => {
      expect(save()).toBeDisabled();
    });
    server.use(http.get(SETTINGS_URL, () => coded(403, 'workspace.forbidden')));
    held.answer();
    await waitFor(() => {
      expect(screen.queryByLabelText('API address')).not.toBeInTheDocument();
    });
  });

  it('says a lost save may have gone through, keeps the key typed and reads again', async () => {
    const state = serve({ own: aiProviderMock() });
    server.use(http.put(SETTINGS_URL, () => HttpResponse.error()));
    const { user } = show();
    await shown();
    await user.type(keyField(), TYPED_KEY);
    const before = state.reads;
    await user.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent('may have been saved');
    expect(keyField()).toHaveValue(TYPED_KEY);
    await waitFor(() => {
      expect(state.reads).toBeGreaterThan(before);
    });
  });

  it('shows that own models are off, when a save answers so', async () => {
    const state = serve({ own: aiProviderMock() });
    server.use(
      http.put(SETTINGS_URL, () => {
        state.available = false;
        return coded(503, 'ai.own_provider_unavailable');
      }),
    );
    const { user } = show();
    await shown();
    await user.click(enable());
    await user.click(save());
    expect(await screen.findByText(/switched off by the platform administrator/)).toBeVisible();
    expect(screen.queryByLabelText('Access key')).not.toBeInTheDocument();
    // A refusal on purpose, not an unclear outcome.
    expect(screen.queryByText(/may have been saved/)).not.toBeInTheDocument();
  });

  it('keeps a stored provider removable while own models are off, and says requests fail', async () => {
    const state = serve({ own: aiProviderMock({ enabled: true }), available: false });
    const { user } = show();
    expect(await screen.findByText(/switched off by the platform administrator/)).toBeVisible();
    expect(screen.getByTestId('ai-current')).toHaveTextContent('AI requests fail');
    expect(screen.queryByLabelText('API address')).not.toBeInTheDocument();
    expect(screen.getByText(/••••wxyz/)).toBeVisible();
    await user.click(disconnect());
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
    );
    await waitFor(() => {
      expect(state.removals).toBe(1);
    });
  });

  it('asks for the key again when the server cannot read the stored one', async () => {
    serve({ own: aiProviderMock({ enabled: true, apiKeyUsable: false }) });
    show();
    await shown();
    expect(screen.getByTestId('ai-current')).toHaveTextContent('AI requests fail');
    expect(screen.getByText(/can no longer read the saved key/)).toBeVisible();
  });

  it('checks the saved settings, shows that it works and reads the last contact', async () => {
    const state = serve({ own: aiProviderMock() });
    const held = holdAnswer(() => {
      state.own = aiProviderMock({ lastCheckedAt: '2026-12-31T10:00:00.000Z' });
      return HttpResponse.json({ error: null });
    });
    server.use(http.post(`${SETTINGS_URL}/test`, held.handler));
    const { user } = show();
    await shown();
    // The place of the result is there before the first check, below all the buttons.
    const place = result();
    expect(place).toHaveClass('min-h-16');
    for (const button of [save(), check(), disconnect()]) {
      expect(button.compareDocumentPosition(place) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getByText(/No result yet/)).toBeVisible();
    await user.click(check());
    await held.asked;
    expect(place).toHaveTextContent('Checking');
    expect(check()).toHaveAttribute('aria-busy', 'true');
    expect(check()).toHaveFocus();
    held.answer();
    await waitFor(() => {
      expect(place).toHaveTextContent('Works');
    });
    expect(result()).toBe(place);
    expect(await screen.findByText(/Last contact: .*2026.*it worked/)).toBeVisible();
  });

  it('asks once while a check is under way', async () => {
    serve({ own: aiProviderMock() });
    let asked = 0;
    const held = holdAnswer(() => HttpResponse.json({ error: null }));
    server.use(
      http.post(`${SETTINGS_URL}/test`, () => {
        asked += 1;
        return held.handler();
      }),
    );
    const { user } = show();
    await shown();
    await user.click(check());
    await held.asked;
    await user.click(check());
    held.answer();
    await waitFor(() => {
      expect(result()).toHaveTextContent('Works');
    });
    expect(asked).toBe(1);
  });

  it.each([
    ['ai.provider_unauthorized', 'rejected its access key', 'Enter the key again'],
    ['ai.provider_unreachable', 'is unreachable', 'Check the address'],
    ['ai.provider_model_not_found', 'no such model', 'a wrong path in the address'],
    ['ai.provider_timeout', 'did not answer in time', 'Try again'],
    ['ai.provider_refused', 'refused the request', 'JSON schema'],
  ])('shows the text of %s and keeps the form values', async (code, text, advice) => {
    serve({ own: aiProviderMock() });
    server.use(http.post(`${SETTINGS_URL}/test`, () => HttpResponse.json({ error: code })));
    const { user } = show();
    await shown();
    await user.click(check());
    await waitFor(() => {
      expect(result()).toHaveTextContent(text);
    });
    expect(result()).toHaveTextContent(advice);
    expect(model()).toHaveValue('example-chat');
    expect(address()).toHaveValue('https://api.example.com/v1');
  });

  it.each([
    [
      'the limit of checks',
      () => coded(429, 'request.rate_limited', { retryAfterMs: 90_000 }),
      'Try again in 2 min',
    ],
    [
      'a short limit of checks',
      () => coded(429, 'request.rate_limited', { retryAfterMs: 4_200 }),
      'Try again in 5 s',
    ],
    ['the AI switched off', () => coded(503, 'ai.disabled'), 'switched off by the platform'],
    ['a server failure', () => coded(503, 'service.unavailable'), 'Couldn’t check'],
    ['no answer', () => HttpResponse.error(), 'Couldn’t check'],
    ['nothing stored any more', () => coded(409, 'request.conflict'), 'no longer stored'],
  ])('says why a check was not made: %s', async (_name, answer, text) => {
    const state = serve({ own: aiProviderMock() });
    server.use(http.post(`${SETTINGS_URL}/test`, answer));
    const { user } = show();
    await shown();
    const before = state.reads;
    await user.click(check());
    await waitFor(() => {
      expect(result()).toHaveTextContent(text);
    });
    await waitFor(() => {
      expect(state.reads).toBeGreaterThan(before);
    });
  });

  it('ai.disabled re-reads the workspace details once (UL-419)', async () => {
    serve({ own: aiProviderMock() });
    server.use(http.post(`${SETTINGS_URL}/test`, () => coded(503, 'ai.disabled')));
    const { user, queryClient } = show();
    await shown();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await user.click(check());
    await waitFor(() => {
      expect(result()).toHaveTextContent('switched off by the platform');
    });

    const workspace = JSON.stringify(getWorkspaceGetBySlugQueryKey(SLUG));
    expect(
      invalidate.mock.calls.filter(([filter]) => JSON.stringify(filter?.queryKey) === workspace),
    ).toHaveLength(1);
  });

  it('checks only saved settings', async () => {
    serve({ own: aiProviderMock() });
    const { user } = show();
    await shown();
    expect(check()).toBeEnabled();
    await user.type(model(), '-2');
    expect(check()).toBeDisabled();
    await user.type(model(), '{Backspace}{Backspace}');
    expect(check()).toBeEnabled();
    await user.type(keyField(), 'a');
    expect(check()).toBeDisabled();
  });

  it.each([
    ['its outcome', () => HttpResponse.json({ error: 'ai.provider_unreachable' }), 'unreachable'],
    ['its failure', () => coded(503, 'service.unavailable'), 'Couldn’t check'],
  ])('drops %s when a check was asked before a save', async (_name, answer, text) => {
    const state = serve({ own: aiProviderMock() });
    const held = holdAnswer(answer);
    server.use(http.post(`${SETTINGS_URL}/test`, held.handler));
    const { user } = show();
    await shown();
    await user.click(check());
    await held.asked;
    await user.type(model(), '-2');
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    // The old check is over for the screen at once: a press checks the new settings.
    expect(result()).not.toHaveTextContent('Checking');
    expect(check()).not.toHaveAttribute('aria-busy');
    held.answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(result()).not.toHaveTextContent(text);
  });

  it('drops an outcome once other settings are stored', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user, queryClient } = show();
    await shown();
    await user.click(check());
    await waitFor(() => {
      expect(result()).toHaveTextContent('Works');
    });
    state.own = aiProviderMock({ version: NEXT_VERSION });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: getWorkspaceAiSettingsGetQueryKey(SLUG) }),
    );
    await waitFor(() => {
      expect(result()).not.toHaveTextContent('Works');
    });
  });

  it.each([
    ['save', 'put'],
    ['check', 'post'],
    ['disconnect', 'delete'],
  ])('drops the late answer of a %s after the account has changed', async (what, method) => {
    startTestSession();
    serve({ own: aiProviderMock() });
    const held = holdAnswer(() =>
      method === 'put'
        ? HttpResponse.json(aiSettingsMock(aiProviderMock({ chatModel: 'late-model' })))
        : method === 'post'
          ? HttpResponse.json({ error: null })
          : new HttpResponse(null, { status: 204 }),
    );
    server.use(
      method === 'put'
        ? http.put(SETTINGS_URL, held.handler)
        : method === 'post'
          ? http.post(`${SETTINGS_URL}/test`, held.handler)
          : http.delete(SETTINGS_URL, held.handler),
    );
    const { user, queryClient } = show();
    await shown();
    if (what === 'save') {
      await user.click(enable());
      await user.click(save());
    } else if (what === 'check') await user.click(check());
    else {
      await user.click(disconnect());
      await user.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
      );
    }
    await held.asked;
    await leaveFromAnotherTab({ nextUserSignsIn: true });
    const next = aiSettingsMock(aiProviderMock({ chatModel: 'next-model' }));
    act(() => {
      queryClient.setQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG), next);
    });
    held.answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(queryClient.getQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG))).toEqual(next);
    expect(screen.queryByText('Works')).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('asks before it disconnects and says the shared model takes over', async () => {
    const state = serve({ own: aiProviderMock({ enabled: true }) });
    const { user } = show();
    await shown();
    await user.click(disconnect());
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('go back to the shared model');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(state.removals).toBe(0);
    expect(disconnect()).toHaveFocus();

    await user.click(disconnect());
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('ai-current')).toHaveTextContent('the shared model');
    });
    expect(state.removals).toBe(1);
    expect(toast).toHaveBeenCalledExactlyOnceWith({ palette: 'success', title: 'Disconnected' });
    expect(model()).toHaveValue('');
    expect(disconnect()).toBeDisabled();
  });

  it('says a lost disconnect may have gone through and reads again', async () => {
    const state = serve({ own: aiProviderMock() });
    server.use(
      http.delete(SETTINGS_URL, () => {
        state.own = null;
        return HttpResponse.error();
      }),
    );
    const { user } = show();
    await shown();
    await user.click(disconnect());
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('may have been disconnected');
    await waitFor(() => {
      expect(disconnect()).toBeDisabled();
    });
  });

  it.each([403, 404])('shows nothing after a %i of the read', async (status) => {
    const state = serve();
    server.use(
      http.get(SETTINGS_URL, () => {
        state.reads += 1;
        return coded(status, status === 403 ? 'workspace.update_forbidden' : 'workspace.not_found');
      }),
    );
    const { container } = show();
    await waitFor(() => {
      expect(state.reads).toBeGreaterThan(0);
    });
    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
  });

  it('drops the settings a later read refuses', async () => {
    serve({ own: aiProviderMock() });
    const { queryClient, container } = show();
    await shown();
    server.use(http.get(SETTINGS_URL, () => coded(403, 'workspace.update_forbidden')));
    await act(() =>
      queryClient.invalidateQueries({ queryKey: getWorkspaceAiSettingsGetQueryKey(SLUG) }),
    );
    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
    expect(queryClient.getQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG))).toBeUndefined();
  });

  it.each([
    ['save', 403],
    ['check', 404],
    ['disconnect', 403],
  ])('shows nothing after a refused %s until a read succeeds', async (what, status) => {
    const state = serve({ own: aiProviderMock() });
    const refusal = () => coded(status, 'workspace.update_forbidden');
    const { user } = show();
    await shown();
    const held = holdAnswer(() => HttpResponse.json(aiSettingsMock(state.own)));
    server.use(
      http.get(SETTINGS_URL, held.handler),
      http.put(SETTINGS_URL, refusal),
      http.post(`${SETTINGS_URL}/test`, refusal),
      http.delete(SETTINGS_URL, refusal),
    );
    if (what === 'save') {
      await user.click(enable());
      await user.click(save());
    } else if (what === 'check') await user.click(check());
    else {
      await user.click(disconnect());
      await user.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
      );
    }
    await held.asked;
    expect(screen.queryByLabelText('API address')).not.toBeInTheDocument();
    expect(screen.queryByText(/example-chat/)).not.toBeInTheDocument();
    held.answer();
    await shown();
  });

  /** A save refused because of another's settings, which the server then holds to `base`. */
  function held409(state: Server) {
    server.use(
      http.put(SETTINGS_URL, async ({ request }) => {
        const body = (await request.json()) as UpdateWorkspaceAiSettingsRequest;
        state.saves.push(body);
        if (body.base !== (state.own?.version ?? null)) return coded(409, 'request.conflict');
        state.own = aiProviderMock({ chatModel: body.chatModel, version: VERSION(9) });
        return HttpResponse.json(aiSettingsMock(state.own));
      }),
    );
  }
  const reread = (queryClient: ReturnType<typeof show>['queryClient']) =>
    act(() => queryClient.invalidateQueries({ queryKey: getWorkspaceAiSettingsGetQueryKey(SLUG) }));
  const CONFLICT = 'changed meanwhile';

  it('does not move the base by a later read after a conflict', async () => {
    const state = serve({ own: aiProviderMock() });
    held409(state);
    const { user, queryClient } = show();
    await shown();
    await user.clear(model());
    await user.type(model(), 'mine');
    state.own = aiProviderMock({ version: NEXT_VERSION, chatModel: 'colleague-1' });
    await user.click(save());
    expect(await screen.findByText(new RegExp(CONFLICT))).toBeVisible();
    // Another change, which nobody has told this person about.
    state.own = aiProviderMock({ version: VERSION(3), chatModel: 'colleague-2' });
    await reread(queryClient);
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(2);
    });
    expect(state.saves[1]).toMatchObject({ base: NEXT_VERSION });
    expect(state.own.chatModel).toBe('colleague-2');
  });

  it('keeps the old base when the read after a conflict fails, and says so', async () => {
    const state = serve({ own: aiProviderMock() });
    held409(state);
    const { user, queryClient } = show();
    await shown();
    await user.clear(model());
    await user.type(model(), 'mine');
    state.own = aiProviderMock({ version: NEXT_VERSION, chatModel: 'colleague-1' });
    server.use(http.get(SETTINGS_URL, () => coded(500, 'server.internal'), { once: true }));
    await user.click(save());
    const alert = await screen.findByText(/could not be read/);
    expect(alert).not.toHaveTextContent('They were read again');
    await reread(queryClient);
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(2);
    });
    expect(state.saves[1]).toMatchObject({ base: '00000000-0000-4000-8000-000000000001' });
    expect(state.own.chatModel).toBe('colleague-1');
  });

  it('does not send a key to an address that was not on screen when it was typed', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user, queryClient } = show();
    await shown();
    await user.type(keyField(), TYPED_KEY);
    state.own = aiProviderMock({
      version: NEXT_VERSION,
      baseUrl: 'https://colleague.example.com/v1',
    });
    await reread(queryClient);
    await user.click(save());
    expect(await screen.findByText(/address changed since you typed the key/)).toBeVisible();
    expect(keyField()).toHaveValue('');
    expect(save()).toBeDisabled();
    // Save has nothing to do now: the focus goes on to the next button, not to the page.
    expect(check()).toHaveFocus();
    expect(state.saves).toHaveLength(0);
    // Typed again under the new address, it belongs to the settings read now.
    await user.type(keyField(), TYPED_KEY);
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    expect(state.saves[0]).toMatchObject({ base: NEXT_VERSION, apiKey: TYPED_KEY });
  });

  it('sends a key to an address the person changed themselves after typing it', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user } = show();
    await shown();
    await user.type(keyField(), TYPED_KEY);
    await user.clear(address());
    await user.type(address(), 'https://other.example.com/v1');
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
    });
    expect(state.saves[0]).toMatchObject({ apiKey: TYPED_KEY });
  });

  it('forgets a typed key with the form', async () => {
    const state = serve({ own: aiProviderMock() });
    const { user, queryClient } = show();
    await shown();
    await user.type(keyField(), TYPED_KEY);
    state.available = false;
    await reread(queryClient);
    await screen.findByText(/switched off by the platform/);
    state.available = true;
    await reread(queryClient);
    await shown();
    expect(keyField()).toHaveValue('');
    expect(save()).toBeDisabled();
    expect(check()).toBeEnabled();
  });

  it('is not held at saving by a read that hangs after a lost answer', async () => {
    serve({ own: aiProviderMock() });
    const { user } = show();
    await shown();
    await user.type(keyField(), TYPED_KEY);
    const held = holdAnswer(() => HttpResponse.json(aiSettingsMock(aiProviderMock())));
    server.use(
      http.put(SETTINGS_URL, () => HttpResponse.error()),
      http.get(SETTINGS_URL, held.handler),
    );
    await user.click(save());
    await held.asked;
    await waitFor(() => {
      expect(save()).not.toHaveAttribute('aria-busy');
    });
    expect(keyField()).not.toHaveAttribute('readonly');
    held.answer();
  });

  it('is not held at saving by the read that follows a conflict', async () => {
    const state = serve({ own: aiProviderMock() });
    held409(state);
    const { user } = show();
    await shown();
    await user.click(enable());
    state.own = aiProviderMock({ version: NEXT_VERSION });
    const held = holdAnswer(() => HttpResponse.json(aiSettingsMock(state.own)));
    server.use(http.get(SETTINGS_URL, held.handler));
    await user.click(save());
    await held.asked;
    await waitFor(() => {
      expect(save()).not.toHaveAttribute('aria-busy');
    });
    expect(screen.getByText(/Reading the settings/)).toBeVisible();
    held.answer();
    expect(await screen.findByText(/They were read again/)).toBeVisible();
  });

  it('says nothing of an older conflict once the settings are disconnected', async () => {
    const state = serve({ own: aiProviderMock() });
    held409(state);
    const { user } = show();
    await shown();
    await user.click(enable());
    state.own = aiProviderMock({ version: NEXT_VERSION });
    const held = holdAnswer(() => HttpResponse.json(aiSettingsMock(state.own)));
    server.use(http.get(SETTINGS_URL, held.handler));
    await user.click(save());
    await held.asked;
    await user.click(disconnect());
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
    );
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    held.answer();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText(/Not saved|changed meanwhile/)).not.toBeInTheDocument();
  });

  it('keeps the label, and so the width, of Save while it saves', async () => {
    serve({ own: aiProviderMock() });
    const held = holdAnswer(() => coded(500, 'server.internal'));
    server.use(http.put(SETTINGS_URL, held.handler));
    const { user } = show();
    await shown();
    await user.click(enable());
    await user.click(save());
    await held.asked;
    expect(save()).toHaveAttribute('aria-busy', 'true');
    expect(save()).toHaveAttribute('data-loading', 'true');
    expect(within(save()).getByText('Save')).toHaveClass('opacity-0');
    // A browser takes the focus from a disabled button.
    act(() => {
      const heading = screen.getByRole('heading', { name: 'AI model' });
      heading.focus();
      heading.blur();
    });
    expect(document.body).toHaveFocus();
    held.answer();
    await waitFor(() => {
      expect(save()).toHaveFocus();
    });
  });

  it('puts the focus on the heading when the disconnect window is closed while it runs', async () => {
    serve({ own: aiProviderMock() });
    const held = holdAnswer(() => new HttpResponse(null, { status: 204 }));
    server.use(http.delete(SETTINGS_URL, held.handler));
    const { user } = show();
    await shown();
    await user.click(disconnect());
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
    );
    await held.asked;
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'AI model' })).toHaveFocus();
    });
    held.answer();
  });

  it.each([
    ['success', () => new HttpResponse(null, { status: 204 }), 'Disconnected'],
    ['an unclear answer', () => new HttpResponse('Bad gateway', { status: 502 }), null],
    ['a lost answer', () => HttpResponse.error(), null],
    ['a refused try', () => coded(429, 'request.rate_limited'), null],
  ])('takes no text while a disconnect runs, until %s', async (_, answer, said) => {
    serve({ own: aiProviderMock() });
    const held = holdAnswer(answer);
    server.use(http.delete(SETTINGS_URL, held.handler));
    const { user } = show();
    await shown();
    await user.clear(model());
    await user.type(model(), 'typed-before');
    await user.click(disconnect());
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
    );
    await held.asked;
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    // The success empties the form: what is typed now would go with it, unseen.
    for (const field of [address(), model(), keyField()]) {
      const before = (field as HTMLInputElement).value;
      await user.type(field, 'x');
      expect(field).toHaveFocus();
      expect(field).toHaveValue(before);
    }

    held.answer();
    if (said) {
      await waitFor(() => {
        expect(toast).toHaveBeenCalledExactlyOnceWith({ palette: 'success', title: said });
      });
    } else {
      await screen.findByRole('alert');
      expect(model()).toHaveValue('typed-before');
    }
    await waitFor(() => {
      expect(model()).not.toHaveAttribute('readonly');
    });
    // The focus stays where the person put it, and the field takes text again.
    expect(keyField()).toHaveFocus();
    await user.type(model(), '-more');
    expect(model()).toHaveValue(said ? '-more' : 'typed-before-more');
  });

  it('keeps room under each field for its longest hint or error', async () => {
    serve();
    const { user } = show();
    await shown();
    const room = (field: HTMLElement) =>
      [
        ...document
          .getElementById(field.getAttribute('aria-describedby') ?? '')!
          .querySelectorAll('[data-text]'),
      ].map((place) => place.getAttribute('data-text'));
    const before = [address(), model(), keyField()].map(room);
    expect(before[0]).toContain(
      'This address is not allowed. Enter a public https address of the provider.',
    );
    expect(before[2]).toEqual(
      expect.arrayContaining([
        'Saved key: ••••MMMM. Leave empty to keep it. A new address needs the key again.',
        'The saved key cannot be used with these settings. Enter the access key again.',
        'The server can no longer read the saved key. Enter it again.',
      ]),
    );
    await user.type(model(), 'example-chat');
    await user.click(save());
    await screen.findByText('Enter the access key', { selector: 'span:not([data-text])' });
    expect([address(), model(), keyField()].map(room)).toEqual(before);
  });

  it('writes nothing when the account changes between the answer and the cache', async () => {
    startTestSession();
    const state = serve({ own: aiProviderMock() });
    const { user, queryClient } = show();
    await shown();
    await user.click(enable());
    const next = aiSettingsMock(aiProviderMock({ chatModel: 'next-model' }));
    const cancel = queryClient.cancelQueries.bind(queryClient);
    let isLeft = false;
    vi.spyOn(queryClient, 'cancelQueries').mockImplementation(async (...args) => {
      await cancel(...args);
      if (isLeft) return;
      isLeft = true;
      await leaveFromAnotherTab({ nextUserSignsIn: true });
      queryClient.setQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG), next);
    });
    await user.click(save());
    await waitFor(() => {
      expect(state.saves).toHaveLength(1);
      expect(isLeft).toBe(true);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(queryClient.getQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG))).toEqual(next);
    expect(toast).not.toHaveBeenCalled();
  });

  it.each(['save', 'check', 'disconnect'])(
    'a refused %s of the session before changes nothing for the next account',
    async (what) => {
      startTestSession();
      serve({ own: aiProviderMock() });
      const held = holdAnswer(() => coded(403, 'workspace.forbidden'));
      server.use(
        http.put(SETTINGS_URL, held.handler),
        http.post(`${SETTINGS_URL}/test`, held.handler),
        http.delete(SETTINGS_URL, held.handler),
      );
      const { user, queryClient } = show();
      await shown();
      if (what === 'save') {
        await user.click(enable());
        await user.click(save());
      } else if (what === 'check') await user.click(check());
      else {
        await user.click(disconnect());
        await user.click(
          within(await screen.findByRole('dialog')).getByRole('button', { name: 'Disconnect' }),
        );
      }
      await held.asked;
      await act(() => leaveFromAnotherTab());
      const next = aiSettingsMock(aiProviderMock({ chatModel: 'next-model' }));
      act(() => {
        queryClient.setQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG), next);
      });
      const reset = vi.spyOn(queryClient, 'resetQueries');
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      held.answer();
      await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
      expect(queryClient.getQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG))).toEqual(next);
      expect(reset).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
    },
  );

  it('offers to read again after a failed load', async () => {
    const state = serve();
    server.use(http.get(SETTINGS_URL, () => coded(500, 'server.internal'), { once: true }));
    const { user } = show();
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await shown();
    expect(state.reads).toBe(1);
  });

  it('forgets the settings when the role is lost', async () => {
    const state = serve({ own: aiProviderMock() });
    const { queryClient, container } = show();
    await shown();
    state.role = 'MEMBER';
    await act(() =>
      queryClient.invalidateQueries({ queryKey: getWorkspaceGetBySlugQueryKey(SLUG) }),
    );
    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });
    await waitFor(() => {
      expect(queryClient.getQueryData(getWorkspaceAiSettingsGetQueryKey(SLUG))).toBeUndefined();
    });
  });

  it('has its texts in Russian', async () => {
    serve({ own: aiProviderMock() });
    show('ru');
    expect(await screen.findByRole('heading', { name: 'ИИ-модель' })).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Проверить подключение' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Отключить' })).toBeEnabled();
  });
});
