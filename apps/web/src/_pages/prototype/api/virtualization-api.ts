import { type CatchUpPage, GetMessagesResponse } from '@app/contracts';
import { apiFetch } from '@/shared/api';

// EXPERIMENTAL (UL-188 spike): history reads for the virtualization benchmark page. Unlike
// ../api/prototype-api.ts (socket prototype, no auth), this goes through apiFetch so the real
// api's Bearer auth applies — the seeded 5000-message channel lives in Postgres, not in MSW.

/**
 * One history page of `GET /api/channels/:channelId/messages`. `beforeSeq` walks backwards from
 * a known seq; both absent fetches the newest page. An invalid payload throws like a failed
 * request — the spike surface shows it as an error state.
 */
export async function fetchSpikeMessages(
  channelId: string,
  query: { beforeSeq?: string; limit?: string },
): Promise<CatchUpPage> {
  const search = new URLSearchParams();
  if (query.beforeSeq !== undefined) search.set('beforeSeq', query.beforeSeq);
  if (query.limit !== undefined) search.set('limit', query.limit);
  const suffix = search.size === 0 ? '' : `?${search.toString()}`;
  const payload = await apiFetch<unknown>(
    `/api/channels/${encodeURIComponent(channelId)}/messages${suffix}`,
  );
  const result = GetMessagesResponse.safeParse(payload);
  if (!result.success) {
    console.warn('virtualization spike: invalid GET messages payload', result.error);
    throw new Error('GET messages returned an invalid payload');
  }
  return result.data;
}
