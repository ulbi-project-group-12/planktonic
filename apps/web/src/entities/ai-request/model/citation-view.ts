import type { AiCitation, AiSourceType } from '@app/contracts';
import { inAppPath } from '@/shared/lib';

/** What the reader sees of one source. */
export type CitationView =
  | { n: number; state: 'available'; type: AiSourceType; href: string; excerpt: string }
  | { n: number; state: 'deleted' | 'noAccess' };

/**
 * A source that cannot be opened keeps its number and nothing else: its type and id say something
 * of a place the reader may not see. The api has checked `url` already, but a cached answer or an
 * older api has not, so an address that leaves the app counts as no access.
 */
export function citationView(citation: AiCitation): CitationView {
  const { n } = citation;
  if (citation.state === 'DELETED') return { n, state: 'deleted' };
  const href = citation.state === 'AVAILABLE' ? inAppPath(citation.url) : undefined;
  if (citation.state !== 'AVAILABLE' || href === undefined) return { n, state: 'noAccess' };
  return { n, state: 'available', type: citation.sourceType, href, excerpt: citation.text.trim() };
}
