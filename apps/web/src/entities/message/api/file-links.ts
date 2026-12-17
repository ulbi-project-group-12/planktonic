import { type QueryClient, skipToken, useQuery } from '@tanstack/react-query';
import {
  FILE_SIGN_MAX_IDS,
  FILE_SIGN_URL_TTL_SECONDS,
  type SignedFile,
  SignFilesResponse,
} from '@app/contracts';
import { filesSign } from '@/shared/api';

type SignBatch = (ids: string[]) => Promise<SignFilesResponse>;

interface Waiter {
  resolve: (file: SignedFile) => void;
  reject: (error: unknown) => void;
}

/**
 * Collects the file ids asked for within one tick and signs them in one `POST /files/sign`
 * (UL-267, architecture §9): the rows a virtualized feed mounts together ask together, so a page
 * of images costs one request, not one per image. More than `FILE_SIGN_MAX_IDS` ids are split.
 */
export function createLinkBatcher(sign: SignBatch) {
  let pending = new Map<string, Waiter[]>();
  let scheduled = false;

  const flush = async () => {
    scheduled = false;
    const batch = pending;
    pending = new Map();
    const ids = [...batch.keys()];
    for (let start = 0; start < ids.length; start += FILE_SIGN_MAX_IDS) {
      const chunk = ids.slice(start, start + FILE_SIGN_MAX_IDS);
      try {
        const { files } = await sign(chunk);
        const byId = new Map(files.map((file) => [file.id, file]));
        for (const id of chunk) {
          const file = byId.get(id) ?? { id, status: 'unavailable' as const };
          for (const waiter of batch.get(id) ?? []) waiter.resolve(file);
        }
      } catch (error) {
        for (const id of chunk) for (const waiter of batch.get(id) ?? []) waiter.reject(error);
      }
    }
  };

  return (id: string): Promise<SignedFile> =>
    new Promise((resolve, reject) => {
      const waiters = pending.get(id) ?? [];
      waiters.push({ resolve, reject });
      pending.set(id, waiters);
      if (!scheduled) {
        scheduled = true;
        // A macrotask, not a microtask: every row of the same render has subscribed by then.
        setTimeout(() => {
          void flush();
        }, 0);
      }
    });
}

const loadLink = createLinkBatcher(async (ids) =>
  SignFilesResponse.parse(await filesSign({ ids })),
);

/**
 * A link is fresh for most of its ten minutes: a row mounted again later (scrolled back into the
 * virtual list, a tab left open for an hour) asks for a new one. An image that fails to load with
 * a link that expired anyway refetches it (`refetch`).
 */
const LINK_FRESH_MS = (FILE_SIGN_URL_TTL_SECONDS - 120) * 1000;

/**
 * `unavailable` is also what one element of a batch degrades to when its check throws on the
 * server (UL-765), so it may be transient: ask again a couple of times a few seconds apart, and
 * never hold it as fresh for a link's lifetime. A foreign id costs those two extra (batched) asks.
 */
const UNAVAILABLE_RETRIES = 2;
const UNAVAILABLE_RETRY_MS = 5_000;

export function linkStaleTime(data: SignedFile | undefined): number {
  return data?.status === 'unavailable' ? 0 : LINK_FRESH_MS;
}

/**
 * `fetches` is how many fetches the query has finished, failed ones included (the first one too):
 * a retry that errors leaves the data `unavailable`, so it must still use up the budget.
 */
export function linkRefetchInterval(data: SignedFile | undefined, fetches: number): number | false {
  return data?.status === 'unavailable' && fetches <= UNAVAILABLE_RETRIES
    ? UNAVAILABLE_RETRY_MS
    : false;
}

/**
 * The `refetchInterval` of `useFileLink`, read from the query's state: every finished fetch counts,
 * a failed one too, since an error leaves `dataUpdateCount` and the `unavailable` data unchanged.
 */
export function fileLinkRefetchInterval(state: {
  data: SignedFile | undefined;
  dataUpdateCount: number;
  errorUpdateCount: number;
}): number | false {
  return linkRefetchInterval(state.data, state.dataUpdateCount + state.errorUpdateCount);
}

export function fileLinkQueryKey(fileId: string) {
  return ['files', 'link', fileId] as const;
}

/** The signed links of one file, batched with every other file asked for in the same tick. */
export function useFileLink(fileId: string, enabled = true) {
  return useQuery({
    queryKey: fileLinkQueryKey(fileId),
    queryFn: () => loadLink(fileId),
    enabled,
    staleTime: (query) => linkStaleTime(query.state.data),
    refetchInterval: (query) => fileLinkRefetchInterval(query.state),
    gcTime: FILE_SIGN_URL_TTL_SECONDS * 1000,
    retry: 1,
  });
}

/**
 * How the worker settled an image, as `file:ready` announced it (UL-268): READY with its upright
 * size, or REJECTED.
 */
export type SettledFile =
  { status: 'READY'; width: number; height: number } | { status: 'REJECTED' };

export function settledFileQueryKey(fileId: string) {
  return ['files', 'settled', fileId] as const;
}

/**
 * Records how the worker settled an image (UL-268). Kept by file id, not only in the cached
 * feed: the event can arrive before `message:new` brings the row (they come from different
 * processes), and the row it then brings still says PENDING. The image reads this record too, so
 * it shows the result whichever came first.
 */
export function markFileSettled(queryClient: QueryClient, fileId: string, settled: SettledFile) {
  queryClient.setQueryData<SettledFile>(settledFileQueryKey(fileId), settled);
}

/** What `markFileSettled` recorded for this file, if anything; never fetches. */
export function useSettledFile(fileId: string): SettledFile | undefined {
  return useQuery<SettledFile>({
    queryKey: settledFileQueryKey(fileId),
    queryFn: skipToken,
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
  }).data;
}
