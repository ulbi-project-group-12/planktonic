import { useQuery } from '@tanstack/react-query';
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
