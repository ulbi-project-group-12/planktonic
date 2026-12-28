import { act } from '@testing-library/react';
import { useQuery } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from 'vitest';
import type {
  MessageResponse,
  ScheduledMessageResponse,
  ThreadReplyResponse,
} from '@app/contracts';
import {
  type createQueryClient,
  getScheduledMessagesListQueryKey,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession } from '@/shared/lib/testing';
import * as toastModule from '@/shared/ui/toast';
import { resetComposerDrafts } from './composer-drafts';
import {
  eraseKeptTexts,
  getMessageEdit,
  getReplyEdit,
  getScheduledEdit,
  nextKeptId,
  setMessageEdit,
  setReplyEdit,
  setScheduledEdit,
  useReplyEdit,
} from './kept-texts';
import { type MessageEditing, useMessageEditing } from './message-editing';
import { messagesQueryKey } from './messages';
import { useCloseDeletedReplyEdit, useSaveReplyEdit } from './reply-editing';
import { useSaveScheduledEdit } from './scheduled-editing';
import { threadQueryKey } from './thread';

/**
 * Saves, reads, events, deletions, a lost access and a sign-out in a random order, each answer late
 * or lost. Whatever the order: a typed text ends stored, still in its edit or in a toast to copy,
 * unless the person dropped it or may not have it any more.
 */

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-0000000000f1';
const ID = '019a8f00-0000-7000-8000-0000000000aa';
const SEEDS = Array.from({ length: 40 }, (_, index) => index + 1);
const KINDS = ['message', 'reply', 'scheduled'] as const;
type Kind = (typeof KINDS)[number];

/** Mulberry32: the same order for the same seed. */
function randomOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

interface Stored {
  body: string;
  version: number;
  deleted: boolean;
}

const asMessage = ({ body, version, deleted }: Stored): MessageResponse => ({
  id: ID,
  seq: '1',
  channelId: CHANNEL,
  authorId: ROOT,
  clientMsgId: ID,
  body: deleted ? '' : body,
  createdAt: '2026-12-10T10:00:00.000Z',
  version,
  editedAt: null,
  deletedAt: deleted ? '2026-12-10T11:00:00.000Z' : null,
  deletedByModerator: false,
});
const asReply = (stored: Stored): ThreadReplyResponse => ({
  ...asMessage(stored),
  parentId: ROOT,
  threadSeq: 1,
});
const asScheduled = ({ body }: Stored): ScheduledMessageResponse => ({
  id: ID,
  channelId: CHANNEL,
  clientMsgId: ID,
  body,
  sendAt: '2099-12-11T06:00:00.000Z',
  status: 'pending',
  failureCode: null,
  createdAt: '2026-12-10T10:00:00.000Z',
});
const refusal = (statusCode: number, code: string) =>
  HttpResponse.json({ statusCode, code, message: code, error: code }, { status: statusCode });

/** What the cache holds of `stored`. */
function putInCache(
  queryClient: ReturnType<typeof createQueryClient>,
  kind: Kind,
  stored: Stored,
): void {
  if (kind === 'scheduled') {
    queryClient.setQueryData(getScheduledMessagesListQueryKey({ channelId: CHANNEL }), {
      scheduledMessages: stored.deleted ? [] : [asScheduled(stored)],
    });
    return;
  }
  const page =
    kind === 'message'
      ? { messages: [asMessage(stored)], hasMore: false }
      : {
          root: { ...asMessage({ body: 'root', version: 1, deleted: false }), id: ROOT },
          replies: [asReply(stored)],
          hasMore: false,
        };
  queryClient.setQueryData(
    kind === 'message' ? messagesQueryKey(CHANNEL) : threadQueryKey(CHANNEL, ROOT),
    { pages: [page], pageParams: [null] },
  );
}

let editing: MessageEditing;
let saveReply: () => void;
let saveScheduled: () => Promise<void>;
function Probe() {
  editing = useMessageEditing(CHANNEL, () => undefined);
  saveReply = useSaveReplyEdit(ROOT);
  saveScheduled = useSaveScheduledEdit(CHANNEL, ID, () => undefined);
  const thread = useQuery<{ pages: { replies: ThreadReplyResponse[] }[] }>({
    queryKey: threadQueryKey(CHANNEL, ROOT),
    enabled: false,
  });
  useCloseDeletedReplyEdit(ROOT, useReplyEdit(ROOT), thread.data?.pages[0]?.replies ?? []);
  return null;
}

const editOf = (kind: Kind) => {
  if (kind === 'message') return getMessageEdit(CHANNEL);
  return kind === 'reply' ? getReplyEdit(ROOT) : getScheduledEdit(CHANNEL, ID);
};

function begin(kind: Kind, seen: Stored): void {
  const text = { text: seen.body, picks: [], saving: null, session: nextKeptId() };
  if (kind === 'message') editing.start(asMessage(seen));
  else if (kind === 'reply') {
    const reply = asReply(seen);
    setReplyEdit(ROOT, { ...text, channelId: CHANNEL, reply, initialText: seen.body, error: null });
  } else {
    const item = asScheduled(seen);
    setScheduledEdit(CHANNEL, ID, { ...text, item, seen: [seen.body], isGone: false });
  }
}

function change(kind: Kind, text: string | null): void {
  if (kind === 'message') {
    const edit = getMessageEdit(CHANNEL);
    setMessageEdit(CHANNEL, edit && text !== null ? { ...edit, text, error: null } : null);
  } else if (kind === 'reply') {
    const edit = getReplyEdit(ROOT);
    setReplyEdit(ROOT, edit && text !== null ? { ...edit, text, error: null } : null);
  } else {
    const edit = getScheduledEdit(CHANNEL, ID);
    setScheduledEdit(CHANNEL, ID, edit && text !== null ? { ...edit, text } : null);
  }
}

let toasts: MockInstance<typeof toastModule.toast>;
beforeEach(() => {
  startTestSession();
  resetComposerDrafts();
  toasts = vi.spyOn(toastModule, 'toast');
});
afterEach(() => {
  toasts.mockRestore();
});

it.each(KINDS.flatMap((kind) => SEEDS.map((seed) => [kind, seed] as const)))(
  'loses no typed text of a %s without a word (order %i)',
  async (kind, seed) => {
    const random = randomOf(seed * 7919);
    const log: string[] = [];
    const stored: Stored = { body: 'text 0', version: 1, deleted: false };
    /** What each version said, so a text can be looked up. */
    const versions = new Map([[1, 'text 0']]);
    const held: (() => void)[] = [];
    let answeredSaves: string[] = [];
    let lastRead: string | null = null;
    const overwritten: string[] = [];
    const write = (body: string) => {
      stored.body = body;
      stored.version += 1;
      versions.set(stored.version, body);
    };
    /** Answers when the test lets it, with what the server had when it was asked. */
    const answer = (response: Response, name: string, onAnswer?: () => void) => {
      const isLost = random() < 0.25;
      return new Promise<Response>((resolve) => {
        held.push(() => {
          log.push(`${name} ${isLost ? 'lost' : 'answered'}`);
          if (!isLost) onAnswer?.();
          resolve(isLost ? HttpResponse.error() : response);
        });
      });
    };
    const patch = async ({ request }: { request: Request }) => {
      const data = (await request.json()) as { body: string; version?: number };
      log.push(`PATCH ${data.body}@${String(data.version)}`);
      // A read just before has shown a text that the author has neither written nor been shown.
      const seen = getScheduledEdit(CHANNEL, ID)?.seen;
      if (lastRead !== null && lastRead !== data.body && seen && !seen.includes(lastRead)) {
        overwritten.push(lastRead);
      }
      if (stored.deleted) {
        const code = kind === 'scheduled' ? 'scheduled_message.not_found' : 'message.not_found';
        return answer(refusal(404, code), 'not found');
      }
      if (data.version !== undefined && data.version !== stored.version) {
        return answer(refusal(409, 'message.version_conflict'), 'conflict');
      }
      write(data.body);
      const as = { message: asMessage, reply: asReply, scheduled: asScheduled }[kind];
      return answer(HttpResponse.json(as({ ...stored })), 'saved', () => {
        answeredSaves.push(data.body);
      });
    };
    server.use(
      http.patch('*/api/channels/:id/messages/:messageId', patch),
      http.patch('*/api/channels/:id/messages/:rootId/replies/:replyId', patch),
      http.patch('*/api/scheduled-messages/:id', patch),
      http.get('*/api/channels/:id/messages', () =>
        answer(HttpResponse.json({ messages: [asMessage(stored)], hasMore: false }), 'read'),
      ),
      http.get('*/api/scheduled-messages', () => {
        lastRead = null;
        const { body, deleted } = stored;
        const scheduledMessages = deleted ? [] : [asScheduled(stored)];
        return answer(HttpResponse.json({ scheduledMessages }), 'list', () => {
          if (!deleted) lastRead = body;
        });
      }),
    );
    const { queryClient } = renderWithApi(createElement(Probe));
    putInCache(queryClient, kind, stored);
    const tick = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

    /** The edit as it was after the last step, and whether the test itself has ended it since. */
    let before = editOf(kind);
    let isEnded = false;
    let toldBefore = 0;
    const look = () => {
      const now = editOf(kind);
      const info = `${kind} ${String(seed)}: ${log.join(' | ')}`;
      const told = toasts.mock.calls.slice(toldBefore).map(([input]) => input);
      if (isEnded) expect(told, info).toEqual([]);
      else if (before && now?.session !== before.session) {
        const { text } = before;
        const offered = told.some(({ action }) => action !== undefined);
        const savedAt = [...versions].filter(([, body]) => body === text).map(([at]) => at);
        if (!offered) expect(savedAt.length, info).toBeGreaterThan(0);
        // Closed by what a read said: then nothing newer with another text was known.
        if (!offered && !answeredSaves.includes(text) && 'latest' in before && before.latest) {
          expect(Math.max(...savedAt), info).toBeGreaterThanOrEqual(before.latest.version);
        }
      }
      if (now?.session !== before?.session) answeredSaves = [];
      before = now;
      isEnded = false;
      toldBefore = toasts.mock.calls.length;
    };
    const release = async () => {
      const [next] = held.splice(Math.floor(random() * held.length), 1);
      next?.();
      await tick(6);
    };

    let typed = 0;
    for (let step = 0; step < 30; step += 1) {
      const roll = random();
      const edit = editOf(kind);
      if (!edit) {
        if (stored.deleted) break;
        log.push('edit');
        act(() => {
          begin(kind, { ...stored });
        });
        typed += 1;
        act(() => {
          change(kind, `text ${String(typed)}`);
        });
      } else if (roll < 0.3) {
        log.push('save');
        act(() => {
          if (kind === 'reply') saveReply();
          else if (kind === 'scheduled') void saveScheduled();
          else if (getMessageEdit(CHANNEL)?.latest && random() < 0.6) editing.saveOverLatest();
          else editing.save();
        });
        await tick(6);
      } else if (roll < 0.6) await release();
      else if (roll < 0.68 && edit.saving === null) {
        typed += 1;
        log.push(`type ${String(typed)}`);
        act(() => {
          change(kind, `text ${String(typed)}`);
        });
      } else if (roll < 0.8 && !stored.deleted) {
        write(`other ${String(step)}`);
        log.push(`elsewhere @${String(stored.version)}`);
      } else if (roll < 0.9) {
        log.push(`event @${String(stored.version)}`);
        act(() => {
          putInCache(queryClient, kind, stored);
        });
        await tick(1);
      } else if (roll < 0.93) {
        log.push('deleted');
        if (!stored.deleted) stored.version += 1;
        stored.deleted = true;
      } else {
        log.push(roll < 0.95 ? 'cancel' : roll < 0.975 ? 'access lost' : 'signed out');
        isEnded = true;
        act(() => {
          if (roll < 0.95) change(kind, null);
          else if (roll < 0.975) eraseKeptTexts(CHANNEL);
          else {
            sessionStore.setState({ accessToken: undefined });
            startTestSession();
          }
        });
        expect(editOf(kind)).toBeNull();
        // Answers to the edit that has ended: it is not told of any more.
        if (random() < 0.5) await release();
      }
      look();
    }
    while (held.length > 0) {
      await release();
      look();
    }
    expect(overwritten, log.join(' | ')).toEqual([]);
    expect(editOf(kind)?.saving ?? null, log.join(' | ')).toBeNull();
  },
);
