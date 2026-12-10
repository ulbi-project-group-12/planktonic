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

export function fileLinkQueryKey(fileId: string) {
  return ['files', 'link', fileId] as const;
}

/** The signed links of one file, batched with every other file asked for in the same tick. */
export function useFileLink(fileId: string, enabled = true) {
  return useQuery({
    queryKey: fileLinkQueryKey(fileId),
    queryFn: () => loadLink(fileId),
    enabled,
    staleTime: LINK_FRESH_MS,
    gcTime: FILE_SIGN_URL_TTL_SECONDS * 1000,
    retry: 1,
  });
}

/** The upright size of an image the worker made ready, as `file:ready` announced it (UL-268). */
export interface ReadyFileSize {
  width: number;
  height: number;
}

export function readyFileQueryKey(fileId: string) {
  return ['files', 'ready', fileId] as const;
}

/**
 * Records that the worker made an image ready (UL-268). Kept by file id, not only in the cached
 * feed: the event can arrive before `message:new` brings the row (they come from different
 * processes), and the row it then brings still says PENDING. The image reads this record too, so
 * it shows the preview whichever came first.
 */
export function markFileReady(queryClient: QueryClient, fileId: string, size: ReadyFileSize): void {
  queryClient.setQueryData<ReadyFileSize>(readyFileQueryKey(fileId), size);
}

/** What `markFileReady` recorded for this file, if anything; never fetches. */
export function useReadyFile(fileId: string): ReadyFileSize | undefined {
  return useQuery<ReadyFileSize>({
    queryKey: readyFileQueryKey(fileId),
    queryFn: skipToken,
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
  }).data;
}
