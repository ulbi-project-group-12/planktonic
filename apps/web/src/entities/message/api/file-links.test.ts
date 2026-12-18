import { describe, expect, it, vi } from 'vitest';
import { FILE_SIGN_MAX_IDS, type SignFilesResponse } from '@app/contracts';
import {
  createLinkBatcher,
  fileLinkRefetchInterval,
  linkRefetchInterval,
  linkStaleTime,
} from './file-links';

const id = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const expiresAt = '2026-12-10T10:10:00.000Z';

function signing() {
  return vi.fn((ids: string[]): Promise<SignFilesResponse> =>
    Promise.resolve({
      files: ids.map((fileId) => ({
        id: fileId,
        status: 'signed' as const,
        url: `https://files.example.test/${fileId}`,
        thumbUrl: null,
        previewUrl: null,
      })),
      expiresAt,
    }),
  );
}

describe('createLinkBatcher (UL-267)', () => {
  it('signs every id asked for in the same tick with one request', async () => {
    const sign = signing();
    const load = createLinkBatcher(sign);

    const [first, second, again] = await Promise.all([load(id(1)), load(id(2)), load(id(1))]);

    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledWith([id(1), id(2)]);
    expect(first).toMatchObject({ id: id(1), status: 'signed' });
    expect(second).toMatchObject({ id: id(2), status: 'signed' });
    expect(again).toEqual(first);
  });

  it(`splits more than ${String(FILE_SIGN_MAX_IDS)} ids into several requests`, async () => {
    const sign = signing();
    const load = createLinkBatcher(sign);
    await Promise.all(Array.from({ length: FILE_SIGN_MAX_IDS + 1 }, (_, n) => load(id(n + 1))));
    expect(sign.mock.calls.map(([ids]) => ids.length)).toEqual([FILE_SIGN_MAX_IDS, 1]);
  });

  it('reads an id missing from the answer as unavailable', async () => {
    const load = createLinkBatcher(() => Promise.resolve({ files: [], expiresAt }));
    await expect(load(id(1))).resolves.toEqual({ id: id(1), status: 'unavailable' });
  });

  it('rejects every waiter of a failed request', async () => {
    const load = createLinkBatcher(() => Promise.reject(new Error('offline')));
    const results = await Promise.allSettled([load(id(1)), load(id(2))]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  });
});

describe('an unavailable link (UL-765)', () => {
  const unavailable = { id: id(1), status: 'unavailable' as const };
  const signed = {
    id: id(1),
    status: 'signed' as const,
    url: 'https://files.example.test/1',
    thumbUrl: null,
    previewUrl: null,
  };

  it('is never held as fresh, a signed link is', () => {
    expect(linkStaleTime(unavailable)).toBe(0);
    expect(linkStaleTime(signed)).toBeGreaterThan(0);
  });

  it('is asked for again twice, then left alone', () => {
    expect(linkRefetchInterval(unavailable, 1)).toBeGreaterThan(0);
    expect(linkRefetchInterval(unavailable, 2)).toBeGreaterThan(0);
    expect(linkRefetchInterval(unavailable, 3)).toBe(false);
    expect(linkRefetchInterval(signed, 1)).toBe(false);
    expect(linkRefetchInterval(undefined, 0)).toBe(false);
  });

  it('counts failed retries of the query against the same budget', () => {
    // First answer unavailable, then retries that error: an error leaves `dataUpdateCount` at 1
    // and the data unavailable, so only the error count can stop the interval.
    const state = (errorUpdateCount: number) => ({
      data: unavailable,
      dataUpdateCount: 1,
      errorUpdateCount,
    });
    expect(fileLinkRefetchInterval(state(0))).toBeGreaterThan(0);
    expect(fileLinkRefetchInterval(state(1))).toBeGreaterThan(0);
    expect(fileLinkRefetchInterval(state(2))).toBe(false);
    expect(fileLinkRefetchInterval(state(5))).toBe(false);
  });
});
