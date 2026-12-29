import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { taskKeys } from '@/entities/task';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { goOffline, holdAnswer, renderWithApi } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { useTaskFiles } from '../model/use-task-files';
import { TaskView } from './task-view';

vi.mock('next/navigation', () => ({ notFound: vi.fn() }));

const SLUG = 'task-files';
const KEY = 'WEB';
const TASK_PATH = `/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`;
const FILES_PATH = `${TASK_PATH}/files`;
const PROJECT_PATH = `/api/workspaces/${SLUG}/projects/${KEY}`;
const COLUMN = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876eb1', name: 'To do', category: 'TODO' };

// An XHR to another origin passes a preflight in jsdom: the CORS headers let it through.
const S3_CORS = { 'Access-Control-Allow-Origin': '*' };

function s3Response(status: number) {
  return new HttpResponse(null, { status, headers: { ...S3_CORS } });
}

const FILE_PDF = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
  uploaderId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2',
  name: 'spec.pdf',
  size: 2048,
  mime: 'application/pdf',
  status: 'READY',
  width: null,
  height: null,
  createdAt: '2026-12-10T10:00:00.000Z',
};
const FILE_TXT = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
  uploaderId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2',
  name: 'notes.txt',
  size: 512,
  mime: 'text/plain',
  status: 'READY',
  width: null,
  height: null,
  createdAt: '2026-12-10T10:01:00.000Z',
};

const taskBody = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Файлы задачи',
  description: '',
  status: 'TODO',
  column: COLUMN,
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Анна' },
  assignee: null,
  version: 1,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  sourceMessage: null,
};

/** A tiny server: GET answers the current files list, so a refetch after a failure shows it. */
function useTaskApi(initialFiles: (typeof FILE_PDF)[] = []) {
  let files = initialFiles.map((file) => ({ ...file }));
  server.use(
    http.get(TASK_PATH, () => HttpResponse.json({ ...taskBody, files })),
    http.get(`${PROJECT_PATH}/columns`, () => HttpResponse.json([COLUMN])),
    http.get(`${PROJECT_PATH}/assignees`, () => HttpResponse.json([taskBody.author])),
    http.get(`${TASK_PATH}/events`, () => HttpResponse.json({ events: [], nextCursor: null })),
  );
  return {
    get files() {
      return files;
    },
    set files(next) {
      files = next;
    },
  };
}

const view = () => <TaskView workspaceSlug={SLUG} projectKey={KEY} taskKey="WEB-12" />;

/** The hook alone: a page remounts on another task, a caller of the hook need not. */
function hookSetup() {
  const queryClient = createQueryClient({ retry: false });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

async function findFilesBlock() {
  return within(await screen.findByRole('region', { name: 'Файлы' }, { timeout: 5000 }));
}

describe('TaskFiles', () => {
  beforeEach(() => {
    sessionStore.setState({ accessToken: undefined });
    server.use(
      http.options(
        'https://files.example.test/*',
        () => new HttpResponse(null, { status: 204, headers: { ...S3_CORS } }),
      ),
    );
  });

  it('lists the attached files with name and size', async () => {
    useTaskApi([FILE_PDF, FILE_TXT]);
    renderWithApi(view(), { locale: 'ru' });

    const block = await findFilesBlock();
    expect(block.getByText('spec.pdf')).toBeInTheDocument();
    expect(block.getByText('notes.txt')).toBeInTheDocument();
    expect(block.getByRole('button', { name: 'Скачать spec.pdf' })).toBeInTheDocument();
  });

  it('shows an empty state when the task has no files', async () => {
    useTaskApi();
    renderWithApi(view(), { locale: 'ru' });

    const block = await findFilesBlock();
    expect(block.getByText('Пока нет файлов')).toBeInTheDocument();
    expect(block.getByRole('button', { name: 'Прикрепить файлы' })).toBeInTheDocument();
  });

  it('detaches a file: the row leaves the list at once', async () => {
    const api = useTaskApi([FILE_PDF, FILE_TXT]);
    const detached = vi.fn();
    server.use(
      http.delete(`${FILES_PATH}/${FILE_PDF.id}`, () => {
        detached();
        api.files = api.files.filter((file) => file.id !== FILE_PDF.id);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });

    const block = await findFilesBlock();
    await user.click(block.getByRole('button', { name: 'Открепить spec.pdf' }));

    await waitFor(() => {
      expect(block.queryByText('spec.pdf')).not.toBeInTheDocument();
    });
    expect(detached).toHaveBeenCalled();
    expect(block.getByText('notes.txt')).toBeInTheDocument();
  });

  it('puts a file back at once when it could not be detached without a network (UL-843)', async () => {
    useTaskApi([FILE_PDF, FILE_TXT]);
    const user = userEvent.setup();
    renderWithApi(
      <>
        {view()}
        <Toaster />
      </>,
      { locale: 'ru' },
    );
    const block = await findFilesBlock();
    const network = goOffline(server);
    await user.click(block.getByRole('button', { name: 'Открепить spec.pdf' }));

    expect(
      await screen.findByText('Проверьте подключение к сети и попробуйте ещё раз.'),
    ).toBeInTheDocument();
    expect(block.getAllByRole('button', { name: /^Скачать/ }).map((row) => row.ariaLabel)).toEqual([
      'Скачать spec.pdf',
      'Скачать notes.txt',
    ]);
    expect(await network.comeBack()).toEqual([]);
  });

  it.each([
    ['the first one fails first', [0, 1]],
    ['the second one fails first', [1, 0]],
  ])('keeps the order of two files that could not be detached: %s (UL-843)', async (_n, order) => {
    const files = [
      FILE_PDF,
      FILE_TXT,
      { ...FILE_TXT, id: `${FILE_TXT.id.slice(0, -1)}9`, name: 'z' },
    ];
    useTaskApi(files);
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const block = await findFilesBlock();
    const rows = () =>
      block.queryAllByRole('button', { name: /^Скачать/ }).map((row) => row.ariaLabel);
    const all = ['Скачать spec.pdf', 'Скачать notes.txt', 'Скачать z'];
    expect(rows()).toEqual(all);

    const fail = new Map<string, () => void>();
    server.use(
      http.get(TASK_PATH, () => new Promise<never>(() => undefined)),
      http.delete(`${FILES_PATH}/:fileId`, async ({ params }) => {
        await new Promise<void>((resolve) => fail.set(String(params.fileId), resolve));
        return HttpResponse.error();
      }),
    );
    await user.click(block.getByRole('button', { name: 'Открепить spec.pdf' }));
    await user.click(block.getByRole('button', { name: 'Открепить notes.txt' }));
    await waitFor(() => {
      expect(fail.size).toBe(2);
    });
    expect(rows()).toEqual(['Скачать z']);
    for (const [step, index] of order.entries()) {
      fail.get(files[index]!.id)!();
      await waitFor(() => {
        expect(rows()).toHaveLength(step + 2);
      });
    }
    expect(rows()).toEqual(all);
  });

  it('puts a file back by the order of the last read, not of an earlier failure (UL-843)', async () => {
    const late = { ...FILE_TXT, id: `${FILE_TXT.id.slice(0, -1)}9`, name: 'late.txt' };
    // The answer about `late.txt` was slower than its attach: the card does not know it yet.
    const api = useTaskApi([FILE_PDF, FILE_TXT]);
    server.use(http.delete(`${FILES_PATH}/:fileId`, () => HttpResponse.error()));
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const block = await findFilesBlock();
    const rows = () =>
      block.queryAllByRole('button', { name: /^Скачать/ }).map((row) => row.ariaLabel);
    api.files = [FILE_PDF, late, FILE_TXT];
    await user.click(block.getByRole('button', { name: 'Открепить spec.pdf' }));
    const all = ['Скачать spec.pdf', 'Скачать late.txt', 'Скачать notes.txt'];
    await waitFor(() => {
      expect(rows()).toEqual(all);
    });

    const held = holdAnswer(() => HttpResponse.error());
    server.use(
      http.get(TASK_PATH, () => new Promise<never>(() => undefined)),
      http.delete(`${FILES_PATH}/:fileId`, held.handler),
    );
    await user.click(block.getByRole('button', { name: 'Открепить notes.txt' }));
    await held.asked;
    expect(rows()).toHaveLength(2);
    held.answer();
    await waitFor(() => {
      expect(rows()).toHaveLength(3);
    });
    expect(rows()).toEqual(all);
  });

  it('puts a file back into its own task when another one is open by then (UL-843)', async () => {
    const { queryClient, wrapper } = hookSetup();
    const keyOf = (taskKey: string) => taskKeys.detail(SLUG, KEY, taskKey);
    queryClient.setQueryData(keyOf('WEB-12'), { ...taskBody, files: [FILE_PDF] });
    queryClient.setQueryData(keyOf('WEB-13'), { ...taskBody, key: 'WEB-13', files: [FILE_TXT] });
    let fail: (() => void) | undefined;
    server.use(
      http.get('*', () => new Promise<never>(() => undefined)),
      http.delete(`${FILES_PATH}/:fileId`, async () => {
        await new Promise<void>((resolve) => {
          fail = resolve;
        });
        return HttpResponse.error();
      }),
    );
    const { result, rerender } = renderHook(
      ({ taskKey }) => useTaskFiles({ workspaceSlug: SLUG, projectKey: KEY, taskKey }),
      { wrapper, initialProps: { taskKey: 'WEB-12' } },
    );
    const filesOf = (taskKey: string) =>
      queryClient.getQueryData<{ files: { id: string }[] }>(keyOf(taskKey))?.files.map((f) => f.id);
    act(() => {
      result.current.detach(FILE_PDF.id);
    });
    await waitFor(() => {
      expect(fail).toBeDefined();
    });
    expect(filesOf('WEB-12')).toEqual([]);
    rerender({ taskKey: 'WEB-13' });
    fail?.();
    await waitFor(() => {
      expect(result.current.detachError).not.toBeNull();
    });
    expect(filesOf('WEB-12')).toEqual([FILE_PDF.id]);
    expect(filesOf('WEB-13')).toEqual([FILE_TXT.id]);
  });

  it('sends one detach of a file at a time, also when a read brings its row back (UL-843)', async () => {
    const { wrapper } = hookSetup();
    const sent: string[] = [];
    let isLost = true;
    const held = holdAnswer(() =>
      isLost ? HttpResponse.error() : new HttpResponse(null, { status: 204 }),
    );
    server.use(
      http.delete('*/tasks/:taskKey/files/:fileId', ({ params }) => {
        sent.push(`${String(params.taskKey)} ${String(params.fileId)}`);
        return held.handler();
      }),
    );
    const { result, rerender } = renderHook(
      ({ taskKey }) => useTaskFiles({ workspaceSlug: SLUG, projectKey: KEY, taskKey }),
      { wrapper, initialProps: { taskKey: 'WEB-12' } },
    );
    const detach = (fileId: string) => {
      act(() => {
        result.current.detach(fileId);
      });
    };
    detach(FILE_PDF.id);
    await held.asked;
    detach(FILE_PDF.id);
    detach(FILE_TXT.id);
    rerender({ taskKey: 'WEB-13' });
    detach(FILE_PDF.id);
    const first = [`WEB-12 ${FILE_PDF.id}`, `WEB-12 ${FILE_TXT.id}`, `WEB-13 ${FILE_PDF.id}`];
    await waitFor(() => {
      expect(sent).toHaveLength(3);
    });
    expect(sent.toSorted()).toEqual(first.toSorted());

    // Once it has failed, the file can be detached again.
    held.answer();
    await waitFor(() => {
      expect(result.current.detachError).not.toBeNull();
    });
    isLost = false;
    detach(FILE_PDF.id);
    await waitFor(() => {
      expect(sent).toHaveLength(4);
    });
  });

  it('attaches a file that waited for the network to its own task (UL-843)', async () => {
    const { wrapper } = hookSetup();
    const attached = vi.fn();
    const network = goOffline(server);
    const { result, rerender } = renderHook(
      ({ taskKey }) => useTaskFiles({ workspaceSlug: SLUG, projectKey: KEY, taskKey }),
      {
        wrapper,
        initialProps: { taskKey: 'WEB-12' },
      },
    );
    act(() => {
      result.current.attach(FILE_TXT.id).then(attached, attached);
    });
    rerender({ taskKey: 'WEB-13' });
    server.use(http.post('*/files', () => HttpResponse.json(FILE_TXT, { status: 201 })));
    const sent: string[] = [];
    const note = ({ request }: { request: Request }) => {
      if (request.method === 'POST') sent.push(new URL(request.url).pathname);
    };
    server.events.on('request:start', note);
    await network.comeBack();
    await waitFor(() => {
      expect(attached).toHaveBeenCalled();
    });
    server.events.removeListener('request:start', note);
    expect(sent).toEqual([expect.stringMatching(/\/tasks\/WEB-12\/files$/)]);
  });

  it('does not list a file twice when a read has brought it back before the detach failed', async () => {
    useTaskApi([FILE_PDF, FILE_TXT]);
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(
      <>
        {view()}
        <Toaster />
      </>,
      { locale: 'ru' },
    );
    const block = await findFilesBlock();
    let fail: (() => void) | undefined;
    server.use(
      http.delete(`${FILES_PATH}/:fileId`, async () => {
        await new Promise<void>((resolve) => {
          fail = resolve;
        });
        return HttpResponse.error();
      }),
    );
    await user.click(block.getByRole('button', { name: 'Открепить spec.pdf' }));
    await waitFor(() => {
      expect(fail).toBeDefined();
    });
    expect(block.queryByRole('button', { name: 'Скачать spec.pdf' })).not.toBeInTheDocument();
    await queryClient.invalidateQueries();
    expect(await block.findByRole('button', { name: 'Скачать spec.pdf' })).toBeInTheDocument();
    // No later read may tidy up after a double row.
    server.use(http.get(TASK_PATH, () => new Promise<never>(() => undefined)));
    fail?.();

    expect(
      await screen.findByText('Проверьте подключение к сети и попробуйте ещё раз.'),
    ).toBeInTheDocument();
    expect(block.getAllByRole('button', { name: 'Скачать spec.pdf' })).toHaveLength(1);
  });

  it('uploads a picked file and attaches it to the task', async () => {
    const api = useTaskApi();
    const fileId = '00000000-0000-7000-8000-00000000000f';
    const attached = vi.fn();
    server.use(
      http.post('*/api/files/upload-url', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ taskId: taskBody.id, name: 'notes.txt', mime: 'text/plain' });
        expect(body).not.toHaveProperty('channelId');
        return HttpResponse.json(
          {
            file: {
              id: fileId,
              channelId: null,
              taskId: taskBody.id,
              uploaderId: taskBody.author.id,
              name: body.name,
              size: body.size,
              mime: body.mime,
              status: 'PENDING',
              createdAt: '2026-12-10T10:00:00.000Z',
            },
            uploadUrl: 'https://files.example.test/bucket/key?X-Amz-Signature=abc',
            uploadHeaders: { 'Content-Type': 'text/plain' },
            expiresAt: '2026-12-10T10:05:00.000Z',
          },
          { status: 201 },
        );
      }),
      http.put('https://files.example.test/bucket/key', () => s3Response(200)),
      http.post(`*/api/files/${fileId}/complete`, () =>
        HttpResponse.json({
          id: fileId,
          channelId: null,
          taskId: taskBody.id,
          uploaderId: taskBody.author.id,
          name: 'notes.txt',
          size: 512,
          mime: 'text/plain',
          status: 'READY',
          createdAt: '2026-12-10T10:00:00.000Z',
        }),
      ),
      http.post(FILES_PATH, async ({ request }) => {
        const body = (await request.json()) as { fileId: string };
        attached(body);
        const file = { ...FILE_TXT, id: body.fileId };
        api.files = [...api.files, file];
        return HttpResponse.json(file, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });

    const block = await findFilesBlock();
    const input = block.getByLabelText('Прикрепить файлы', { selector: 'input' });
    await user.upload(input, new File(['x'.repeat(512)], 'notes.txt', { type: 'text/plain' }));

    await waitFor(() => {
      expect(attached).toHaveBeenCalledWith({ fileId });
    });
    // The attached file moved from the upload rows into the files list.
    await waitFor(() => {
      expect(block.getByRole('button', { name: 'Скачать notes.txt' })).toBeInTheDocument();
    });
  });
  /** Upload mocks for two files at once: the file id keyed by the picked name. */
  function useTwoFileUpload(ids: Record<string, string>) {
    const nameOf = Object.fromEntries(
      Object.entries(ids).map(([name, id]) => [id, name]),
    ) as Record<string, string>;
    server.use(
      http.post('*/api/files/upload-url', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const fileId = ids[body.name as string] ?? '00000000-0000-7000-8000-0000000000ff';
        return HttpResponse.json(
          {
            file: {
              id: fileId,
              channelId: null,
              taskId: taskBody.id,
              uploaderId: taskBody.author.id,
              name: body.name,
              size: body.size,
              mime: body.mime,
              status: 'PENDING',
              createdAt: '2026-12-10T10:00:00.000Z',
            },
            uploadUrl: `https://files.example.test/bucket/${fileId}?X-Amz-Signature=abc`,
            uploadHeaders: { 'Content-Type': 'text/plain' },
            expiresAt: '2026-12-10T10:05:00.000Z',
          },
          { status: 201 },
        );
      }),
      http.put('https://files.example.test/bucket/*', () => s3Response(200)),
      http.post('*/api/files/:fileId/complete', ({ params }) =>
        HttpResponse.json({
          id: params.fileId,
          channelId: null,
          taskId: taskBody.id,
          uploaderId: taskBody.author.id,
          name: nameOf[params.fileId as string] ?? 'notes.txt',
          size: 512,
          mime: 'text/plain',
          status: 'READY',
          createdAt: '2026-12-10T10:00:00.000Z',
        }),
      ),
    );
  }

  it('attaches two files whose uploads finish together: both list and both rows leave', async () => {
    const api = useTaskApi();
    useTwoFileUpload({
      'a.txt': '00000000-0000-7000-8000-0000000000a1',
      'b.txt': '00000000-0000-7000-8000-0000000000b2',
    });
    // The first attach answers only after the second one started: the two overlap for sure.
    let attachCalls = 0;
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    server.use(
      http.post(FILES_PATH, async ({ request }) => {
        const body = (await request.json()) as { fileId: string };
        attachCalls += 1;
        if (attachCalls === 1) {
          await gate;
        } else {
          openGate();
        }
        const file = {
          ...FILE_TXT,
          id: body.fileId,
          name: body.fileId.endsWith('a1') ? 'a.txt' : 'b.txt',
        };
        api.files = [...api.files, file];
        return HttpResponse.json(file, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });

    const block = await findFilesBlock();
    const input = block.getByLabelText('Прикрепить файлы', { selector: 'input' });
    await user.upload(input, [
      new File(['x'.repeat(512)], 'a.txt', { type: 'text/plain' }),
      new File(['x'.repeat(512)], 'b.txt', { type: 'text/plain' }),
    ]);

    await waitFor(() => {
      expect(attachCalls).toBe(2);
    });
    await waitFor(() => {
      expect(block.getByRole('button', { name: 'Скачать a.txt' })).toBeInTheDocument();
      expect(block.getByRole('button', { name: 'Скачать b.txt' })).toBeInTheDocument();
    });
    // Both upload rows are cleaned up, not just the one the mutation's callback slot belonged to.
    await waitFor(() => {
      expect(block.queryByRole('button', { name: 'Убрать a.txt' })).not.toBeInTheDocument();
      expect(block.queryByRole('button', { name: 'Убрать b.txt' })).not.toBeInTheDocument();
    });
  });

  it('holds the attach of a file uploaded just before the network was lost (UL-843)', async () => {
    const api = useTaskApi();
    const fileId = '00000000-0000-7000-8000-0000000000c4';
    useTwoFileUpload({ 'notes.txt': fileId });
    const attached = vi.fn();
    let network: ReturnType<typeof goOffline> | undefined;
    server.use(
      http.post(FILES_PATH, async ({ request }) => {
        const body = (await request.json()) as { fileId: string };
        attached(body);
        const file = { ...FILE_TXT, id: body.fileId };
        api.files = [...api.files, file];
        return HttpResponse.json(file, { status: 201 });
      }),
      http.post(
        '*/api/files/:fileId/complete',
        () => {
          network = goOffline(server);
          return undefined;
        },
        { once: true },
      ),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });
    const block = await findFilesBlock();
    const input = block.getByLabelText('Прикрепить файлы', { selector: 'input' });
    await user.upload(input, new File(['x'.repeat(512)], 'notes.txt', { type: 'text/plain' }));
    await waitFor(() => {
      expect(network).toBeDefined();
    });
    // Longer than the attempts of an attach that is not held back (1 s and 2 s apart).
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(attached).not.toHaveBeenCalled();
    expect(block.getByRole('button', { name: 'Убрать notes.txt' })).toBeInTheDocument();

    await network?.comeBack();
    expect(await block.findByRole('button', { name: 'Скачать notes.txt' })).toBeInTheDocument();
    expect(attached.mock.calls).toEqual([[{ fileId }]]);
  }, 10_000);

  it('retries the attach when the answer is lost to a server error', async () => {
    const api = useTaskApi();
    useTwoFileUpload({ 'notes.txt': '00000000-0000-7000-8000-0000000000c3' });
    let attachCalls = 0;
    server.use(
      http.post(FILES_PATH, async ({ request }) => {
        const body = (await request.json()) as { fileId: string };
        attachCalls += 1;
        if (attachCalls === 1) {
          return HttpResponse.json(
            { statusCode: 500, code: 'internal', message: 'boom' },
            { status: 500 },
          );
        }
        const file = { ...FILE_TXT, id: body.fileId };
        api.files = [...api.files, file];
        return HttpResponse.json(file, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(view(), { locale: 'ru' });

    const block = await findFilesBlock();
    const input = block.getByLabelText('Прикрепить файлы', { selector: 'input' });
    await user.upload(input, new File(['x'.repeat(512)], 'notes.txt', { type: 'text/plain' }));

    // The attach is idempotent on the server, so the mutation retries the transient failure
    // itself: the file lands in the list without the user picking it again.
    await waitFor(
      () => {
        expect(attachCalls).toBeGreaterThanOrEqual(2);
        expect(block.getByRole('button', { name: 'Скачать notes.txt' })).toBeInTheDocument();
      },
      { timeout: 8000 },
    );
  });

  it('keeps polling the task while a file stays PENDING', async () => {
    const pending = { ...FILE_TXT, status: 'PENDING' };
    useTaskApi([pending]);
    let reads = 0;
    server.use(
      http.get(TASK_PATH, () => {
        reads += 1;
        return HttpResponse.json({ ...taskBody, files: [pending] });
      }),
    );
    renderWithApi(view(), { locale: 'ru' });

    await findFilesBlock();
    // The one-shot timer of the first implementation read the task exactly once more; while the
    // file stays PENDING the block must go on reading: the third read never came before the fix.
    await waitFor(
      () => {
        expect(reads).toBeGreaterThanOrEqual(3);
      },
      { timeout: 9000 },
    );
  }, 10_000);

  it('lets a poll read slower than the interval finish instead of restarting it', async () => {
    const pending = { ...FILE_TXT, status: 'PENDING' };
    useTaskApi([pending]);
    let reads = 0;
    server.use(
      http.get(TASK_PATH, async () => {
        reads += 1;
        if (reads === 1) return HttpResponse.json({ ...taskBody, files: [pending] });
        // Every poll read takes longer than the 2 s interval and settles the file.
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return HttpResponse.json({ ...taskBody, files: [FILE_TXT] });
      }),
    );
    renderWithApi(view(), { locale: 'ru' });

    await findFilesBlock();
    await new Promise((resolve) => setTimeout(resolve, 8000));
    // The first poll read lands READY and the polling stops. Before the fix every tick aborted
    // the running read and started another, so READY never landed and the reads kept coming.
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(reads).toBeLessThanOrEqual(3);
  }, 12_000);

  it('accepts files dropped onto the block like the composer does', async () => {
    const fileId = '00000000-0000-7000-8000-0000000000aa';
    const api = useTaskApi();
    const attached = vi.fn();
    server.use(
      http.post('*/api/files/upload-url', async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            file: {
              id: fileId,
              channelId: null,
              taskId: taskBody.id,
              uploaderId: taskBody.author.id,
              name: body.name,
              size: body.size,
              mime: body.mime,
              status: 'PENDING',
              createdAt: '2026-12-10T10:00:00.000Z',
            },
            uploadUrl: 'https://files.example.test/bucket/key?X-Amz-Signature=abc',
            uploadHeaders: { 'Content-Type': 'text/plain' },
            expiresAt: '2026-12-10T10:05:00.000Z',
          },
          { status: 201 },
        );
      }),
      http.put('https://files.example.test/bucket/key', () => s3Response(200)),
      http.post(`*/api/files/${fileId}/complete`, () =>
        HttpResponse.json({
          id: fileId,
          channelId: null,
          taskId: taskBody.id,
          uploaderId: taskBody.author.id,
          name: 'notes.txt',
          size: 512,
          mime: 'text/plain',
          status: 'READY',
          createdAt: '2026-12-10T10:00:00.000Z',
        }),
      ),
      http.post(FILES_PATH, async ({ request }) => {
        const body = (await request.json()) as { fileId: string };
        attached(body);
        const file = { ...FILE_TXT, id: body.fileId };
        api.files = [...api.files, file];
        return HttpResponse.json(file, { status: 201 });
      }),
    );
    renderWithApi(view(), { locale: 'ru' });

    const block = await findFilesBlock();
    const zone = block.getByTestId('file-drop-zone');
    const file = new File(['x'.repeat(512)], 'notes.txt', { type: 'text/plain' });
    fireEvent.drop(zone, { dataTransfer: { files: [file], types: ['Files'] } });

    await waitFor(() => {
      expect(attached).toHaveBeenCalledWith({ fileId });
    });
    await waitFor(() => {
      expect(block.getByRole('button', { name: 'Скачать notes.txt' })).toBeInTheDocument();
    });
  });
});
