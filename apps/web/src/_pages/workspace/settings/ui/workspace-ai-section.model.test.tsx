import type { UpdateWorkspaceAiSettingsRequest, WorkspaceAiProvider } from '@app/contracts';
import { notifyManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceAiSettingsGetQueryKey } from '@/shared/api';
import { aiProviderMock, aiSettingsMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { storedValues } from '../model/ai-settings-form';
import { WorkspaceAiSection } from './workspace-ai-section';

// Random orders of typing, saves, checks, disconnects, reads and another admin's changes, with
// answers that are late, lost, failed or a gateway's, with the page left and opened again (UL-538).

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const URL = '*/api/workspaces/t/ai-settings';
const QUERY_KEY = getWorkspaceAiSettingsGetQueryKey('t');
const SEEDS = 40;
const STEPS = 14;

const version = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const coded = (status: number, code: string, extra: object = {}) =>
  HttpResponse.json({ statusCode: status, code, message: code, ...extra }, { status });
const badGateway = () => new HttpResponse('Bad gateway', { status: 502 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The cache tells React at once, so that what the model reads there is what is on the screen.
afterEach(() => {
  notifyManager.setScheduler((notify) => setTimeout(notify, 0));
});
beforeEach(() => {
  notifyManager.setScheduler((notify) => {
    notify();
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});

/** What went wrong in one order. */
async function run(seed: number): Promise<string[]> {
  const next = random(seed);
  const wrong: string[] = [];
  let versions = 1;
  let counter = 0;
  let own: WorkspaceAiProvider | null =
    next() < 0.7 ? aiProviderMock({ version: version(1) }) : null;
  /** The versions the person was told about by the conflict notice. */
  const told = new Set<string>();
  /** The version on screen when the edit began. */
  let startedOn: string | null | undefined;
  /** The address on screen when the key was typed, and any typed by hand since. */
  const addresses = new Set<string>();
  /** The texts that a save has stored. */
  const saved = new Set<string>();
  const noise = () => sleep(Math.floor(next() * 14));

  server.resetHandlers();
  server.use(
    http.get('*/api/workspaces/t', () =>
      HttpResponse.json({ id: 'w', name: 'T', slug: 't', role: 'OWNER', canCreateProject: true }),
    ),
    http.get(URL, async () => {
      const now = own;
      const roll = next();
      await noise();
      return roll < 0.08 ? coded(500, 'server.internal') : HttpResponse.json(aiSettingsMock(now));
    }),
    http.put(URL, async ({ request }) => {
      const body = (await request.json()) as UpdateWorkspaceAiSettingsRequest;
      if ('apiKey' in body && !body.apiKey) wrong.push('empty key sent');
      if (body.apiKey && !addresses.has(body.baseUrl)) wrong.push('key to an unseen address');
      await noise();
      const roll = next();
      if (roll < 0.1) return HttpResponse.error();
      if (roll < 0.16) return coded(500, 'server.internal');
      // An edit begun on a clean form is based on what that form showed.
      const isFresh = startedOn === undefined || body.base === startedOn;
      if ((own?.version ?? null) !== body.base) {
        if (!isFresh && !told.has(String(body.base))) wrong.push('stale base');
        return coded(409, 'request.conflict');
      }
      if (!own && !body.apiKey) {
        return coded(400, 'validation.failed', {
          issues: [{ path: 'apiKey', code: 'validation.required', message: 'x' }],
        });
      }
      if (!isFresh && !told.has(String(body.base))) {
        wrong.push('silent replace');
      }
      const { apiKey, baseUrl, chatModel, enabled, dailyTokenBudget, rpmLimit } = body;
      own = aiProviderMock({
        baseUrl,
        chatModel,
        enabled,
        dailyTokenBudget,
        rpmLimit,
        apiKeyLast4: apiKey?.slice(-4) ?? own?.apiKeyLast4 ?? null,
        version: version(++versions),
      });
      saved.add(chatModel);
      const answer = aiSettingsMock(own);
      // Sometimes late: after reads and others' changes.
      await (next() < 0.25 ? sleep(80) : noise());
      const end = next();
      if (end < 0.1) return HttpResponse.error();
      return end < 0.18 ? badGateway() : HttpResponse.json(answer);
    }),
    http.post(`${URL}/test`, async () => {
      await noise();
      const roll = next();
      if (roll < 0.1) return HttpResponse.error();
      if (!own) return coded(409, 'request.conflict');
      return HttpResponse.json({ error: roll < 0.5 ? null : 'ai.provider_timeout' });
    }),
    http.delete(URL, async () => {
      await noise();
      const roll = next();
      if (roll < 0.1) return HttpResponse.error();
      if (roll < 0.16) return badGateway();
      own = null;
      await (next() < 0.25 ? sleep(80) : noise());
      if (roll < 0.26) return HttpResponse.error();
      return roll < 0.34 ? badGateway() : new HttpResponse(null, { status: 204 });
    }),
  );

  const { queryClient, rerender } = renderWithApi(<WorkspaceAiSection workspaceSlug="t" />);
  /** The newest version the cache has held: nothing older is put back. */
  let newest = 0;
  queryClient.getQueryCache().subscribe(({ query }) => {
    const data = query.state.data as { own?: WorkspaceAiProvider | null } | undefined;
    if (!data?.own) return;
    const held = Number(data.own.version.slice(-12));
    if (held < newest) wrong.push('older settings put back');
    newest = Math.max(newest, held);
  });
  const model = () => screen.queryByLabelText<HTMLInputElement>('Chat model');
  for (let i = 0; i < 40 && !model(); i++) {
    await act(() => sleep(10));
    const retry = screen.queryByRole('button', { name: 'Retry' });
    if (retry) fireEvent.click(retry);
  }
  const stored = () =>
    queryClient.getQueryData<{ own: WorkspaceAiProvider | null }>(QUERY_KEY)?.own ?? null;
  const cached = () => stored()?.version ?? null;
  const button = (name: string) =>
    screen
      .queryAllByRole<HTMLButtonElement>('button', { name, hidden: true })
      .find((found) => !found.closest('[role=dialog]'))!;
  const isBusy = () => button('Save').getAttribute('aria-busy') !== null;
  const addressField = () => screen.getByLabelText<HTMLInputElement>('API address');
  const keyField = () => screen.getByLabelText<HTMLInputElement>('Access key');
  // Read from the fields: Save is also disabled during a disconnect, with the edit still there.
  const isDirty = () => {
    const shown = storedValues(stored());
    return (
      keyField().value !== '' ||
      model()?.value !== shown.chatModel ||
      addressField().value !== shown.baseUrl
    );
  };

  let typed: string | null = null;
  /** On the screen when a disconnect was confirmed: that may empty the form. */
  let givenUp: string | null = null;
  let isTold = false;
  // Noted as the notice appears: a later read must not count as told.
  const listener = new MutationObserver(() => {
    const isShown = document.body.textContent.includes('changed meanwhile');
    if (isShown && !isTold) told.add(String(cached()));
    isTold = isShown;
  });
  listener.observe(document.body, { subtree: true, childList: true, characterData: true });
  /** Saved, or never different from what is stored: the next edit is a new one. */
  const settle = () => {
    // Stored by a save whose answer was lost: the field may follow a colleague's text from here on.
    if (typed !== null && stored()?.chatModel === typed) typed = null;
    if (isDirty() || isBusy()) return;
    typed = null;
    startedOn = undefined;
  };
  const begin = async () => {
    // Draws what has arrived.
    await act(async () => {});
    settle();
    if (startedOn === undefined) startedOn = cached();
  };

  for (let step = 0; step < STEPS; step++) {
    const roll = next();
    const field = model();
    if (!field) {
      await act(() => sleep(10));
      continue;
    }
    if (roll < 0.22 && !field.readOnly) {
      await begin();
      typed = `m${String(++counter)}`;
      fireEvent.change(field, { target: { value: typed } });
    } else if (roll < 0.36) {
      const key = keyField();
      if (!key.readOnly) {
        await begin();
        if (key.value === '') {
          addresses.clear();
          addresses.add(addressField().value);
        }
        fireEvent.change(key, { target: { value: `test-key-${String(++counter)}` } });
      }
    } else if (roll < 0.42 && !addressField().readOnly) {
      await begin();
      const typedAddress = `https://a${String(++counter)}.example.com/v1`;
      addresses.add(typedAddress);
      fireEvent.change(addressField(), { target: { value: typedAddress } });
    } else if (roll < 0.64) {
      fireEvent.click(button('Save'));
      if (next() < 0.3) fireEvent.click(button('Save'));
    } else if (roll < 0.74) {
      fireEvent.click(button('Check connection'));
    } else if (roll < 0.8) {
      if (!button('Disconnect').disabled) {
        fireEvent.click(button('Disconnect'));
        const dialog = await screen.findByRole('dialog');
        const confirm = within(dialog).queryByRole('button', { name: 'Disconnect' });
        if (confirm) {
          givenUp = typed;
          fireEvent.click(confirm);
        }
      }
    } else if (roll < 0.85) {
      // Left and opened again: what was typed goes with the form.
      rerender(<WorkspaceAiSection key={step} workspaceSlug="t" />);
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      typed = null;
      startedOn = undefined;
      addresses.clear();
    } else if (roll < 0.93) {
      own = aiProviderMock({
        version: version(++versions),
        chatModel: `c${String(versions)}`,
        baseUrl: `https://c${String(versions)}.example.com/v1`,
      });
    } else {
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    }
    await act(() => sleep(Math.floor(next() * 16)));
    const now = model();
    if (now && field.isConnected) {
      const isExplained = typed === givenUp || (typed !== null && saved.has(typed));
      if (typed !== null && now.value !== typed && (isDirty() || !isExplained)) {
        wrong.push('typed text lost');
        typed = null;
      }
      settle();
    }
  }

  await act(() => sleep(120));
  if (model() && isBusy()) wrong.push('eternal saving');
  if (model() && button('Check connection').getAttribute('aria-busy')) wrong.push('eternal check');
  const kept = JSON.stringify([
    queryClient
      .getQueryCache()
      .getAll()
      .map((query) => [query.state.data, query.state.error]),
    queryClient.getMutationCache().getAll().length,
    localStorage,
  ]);
  if ((kept + document.body.innerHTML + window.location.href).includes('test-key-')) {
    wrong.push('key in the cache or the markup');
  }
  listener.disconnect();
  cleanup();
  queryClient.clear();
  return wrong.map((what) => `${String(seed)}: ${what}`);
}

describe('WorkspaceAiSection in random orders (UL-538)', () => {
  it('replaces nothing unseen, loses no typed text and sends no key elsewhere', async () => {
    const wrong: string[] = [];
    const last = Number(process.env.AI_MODEL_SEEDS ?? SEEDS);
    for (let seed = 1; seed <= last; seed++) wrong.push(...(await run(seed)));
    expect(wrong).toEqual([]);
  }, 120_000);
});
