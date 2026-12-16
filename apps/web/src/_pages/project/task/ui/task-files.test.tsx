import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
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
