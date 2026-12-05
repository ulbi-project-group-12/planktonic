import { act, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { type MessageEditing, useMessageEditing } from './message-editing';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE: MessageResponse = {
  id: '10000000-0000-7000-8000-000000000001',
  seq: '1',
  channelId: CHANNEL,
  authorId: '00000000-0000-7000-8000-000000000003',
  clientMsgId: '20000000-0000-7000-8000-000000000001',
  body: 'before',
  createdAt: '2026-11-18T10:00:00.000Z',
  version: 1,
  editedAt: null,
};

const conflict = () =>
  HttpResponse.json(
    { statusCode: 409, code: 'message.version_conflict', message: 'Conflict', error: 'Conflict' },
    { status: 409 },
  );

let editing: MessageEditing | undefined;
function Probe() {
  editing = useMessageEditing(CHANNEL);
  return null;
}

describe('useMessageEditing', () => {
  it('keeps the newest stored version when reads of it answer out of order', async () => {
    // The first read is held and answers with version 2; the second answers at once with 3.
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((release) => {
      releaseFirst = release;
    });
    let reads = 0;
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${MESSAGE.id}`, conflict),
      http.get(`*/api/channels/${CHANNEL}/messages`, async () => {
        reads += 1;
        if (reads === 1) {
          await firstHeld;
          return HttpResponse.json({
            messages: [{ ...MESSAGE, body: 'second', version: 2 }],
            hasMore: true,
          });
        }
        return HttpResponse.json({
          messages: [{ ...MESSAGE, body: 'third', version: 3 }],
          hasMore: true,
        });
      }),
    );
    renderWithApi(createElement(Probe));

    act(() => {
      editing?.start(MESSAGE);
    });
    act(() => {
      editing?.save();
    });
    await waitFor(() => {
      expect(reads).toBe(1);
    });
    act(() => {
      editing?.save();
    });
    await waitFor(() => {
      expect(editing?.draft?.latest).toEqual({ body: 'third', version: 3 });
    });

    releaseFirst();
    await waitFor(() => {
      expect(editing?.draft?.latestStatus).toBe('idle');
    });
    expect(editing?.draft?.latest).toEqual({ body: 'third', version: 3 });
    // Reading never moves the base version: only saving over the latest does.
    expect(editing?.draft?.version).toBe(1);
  });
});
