import { useQuery } from '@tanstack/react-query';
import { TASK_MENTIONS_MAX_KEYS, type TaskMention } from '@app/contracts';
import { taskMentions } from '@/shared/api';

/**
 * How long the mentions rendered in one go wait for each other before the request leaves: a feed
 * page mounts its rows within one commit, so they share a single request.
 */
const BATCH_DELAY_MS = 10;

/**
 * How long a loaded status counts as fresh (UL-291). Mentions are a glance, not the source of
 * truth: the card and the board show the live state. Once real-time task events arrive (UL-285)
 * they can invalidate `taskMentionKeys.all` instead of waiting for this.
 */
const MENTION_STALE_MS = 60 * 1000;

interface Waiter {
  resolve: (mention: TaskMention | null) => void;
  reject: (error: unknown) => void;
}

/**
 * The longest number part a real task key can have: task numbers are Postgres int4. A longer
 * key names no task, and asking for it would only lengthen the shared request's URL — a few
 * thousand-digit "keys" in a channel could push it past the server's limit and cost every other
 * mention on the screen its status.
 */
const MAX_NUMBER_DIGITS = 10;

/** The keys asked for one project since the last request left, with who waits for each. */
const pending = new Map<string, Map<string, Waiter[]>>();

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    result.push(items.slice(start, start + size));
  }
  return result;
}

function flush(batchId: string, workspaceSlug: string, projectKey: string) {
  const waiters = pending.get(batchId);
  pending.delete(batchId);
  if (!waiters) return;
  for (const keys of chunks([...waiters.keys()], TASK_MENTIONS_MAX_KEYS)) {
    taskMentions(workspaceSlug, projectKey, { keys: keys.join(',') }).then(
      (found) => {
        const byKey = new Map(found.map((mention) => [mention.key, mention]));
        for (const key of keys) {
          for (const waiter of waiters.get(key) ?? []) waiter.resolve(byKey.get(key) ?? null);
        }
      },
      (error: unknown) => {
        for (const key of keys) {
          for (const waiter of waiters.get(key) ?? []) waiter.reject(error);
        }
      },
    );
  }
}

/**
 * One task's mention facts, through the shared batch: every key asked within `BATCH_DELAY_MS`
 * for the same project goes out in one request (split only past the contract's limit). `null`
 * means the task does not exist or the reader may not see it — the api does not tell them apart.
 */
export function loadTaskMention(
  workspaceSlug: string,
  projectKey: string,
  taskKey: string,
): Promise<TaskMention | null> {
  if (taskKey.length - taskKey.indexOf('-') - 1 > MAX_NUMBER_DIGITS) {
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const batchId = `${workspaceSlug}/${projectKey}`;
    let waiters = pending.get(batchId);
    if (!waiters) {
      waiters = new Map();
      pending.set(batchId, waiters);
      setTimeout(() => {
        flush(batchId, workspaceSlug, projectKey);
      }, BATCH_DELAY_MS);
    }
    const list = waiters.get(taskKey) ?? [];
    list.push({ resolve, reject });
    waiters.set(taskKey, list);
  });
}

export const taskMentionKeys = {
  all: ['taskMention'] as const,
  one: (workspaceSlug: string, projectKey: string, taskKey: string) =>
    ['taskMention', workspaceSlug, projectKey, taskKey] as const,
};

/**
 * The key, title and status of a mentioned task (UL-291). The query cache folds repeated
 * mentions of one key into one entry; distinct keys of one screen share one request.
 */
export function useTaskMention(workspaceSlug: string, projectKey: string, taskKey: string) {
  return useQuery({
    queryKey: taskMentionKeys.one(workspaceSlug, projectKey, taskKey),
    queryFn: () => loadTaskMention(workspaceSlug, projectKey, taskKey),
    staleTime: MENTION_STALE_MS,
  });
}
