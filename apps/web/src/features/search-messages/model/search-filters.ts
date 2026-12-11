/**
 * Search filters as the URL carries them (UL-364): readable, shareable, and restored by "back".
 * The project is its key (as in every other address), the channel and the author their ids, the
 * dates calendar days `YYYY-MM-DD` in the user's own time zone.
 */
export interface SearchFilters {
  project?: string;
  channel?: string;
  author?: string;
  from?: string;
  to?: string;
}

export const SEARCH_FILTER_KEYS = ['project', 'channel', 'author', 'from', 'to'] as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_KEY = /^[A-Z][A-Z0-9]{0,9}$/;

function isDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

/** The filters of a URL; a malformed value is ignored rather than sent to the server. */
export function readSearchFilters(params: Pick<URLSearchParams, 'get'>): SearchFilters {
  const pick = (name: string, valid: (value: string) => boolean) => {
    const value = params.get(name);
    return value !== null && valid(value) ? value : undefined;
  };
  const filters: SearchFilters = {
    project: pick('project', (value) => PROJECT_KEY.test(value)),
    channel: pick('channel', (value) => UUID.test(value)),
    author: pick('author', (value) => UUID.test(value)),
    from: pick('from', isDay),
    to: pick('to', isDay),
  };
  return Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined));
}

/** The start of a calendar day in the user's time zone, as an ISO instant. */
function startOfDay(day: string, plusDays = 0): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(year, month - 1, date + plusDays).toISOString();
}

/**
 * The API's filter params. "From March 1 to March 5" is the half-open interval from the start
 * of March 1 to the start of March 6, both in the user's time zone, so the whole last day counts.
 * `projectId` is resolved by the caller from the project key.
 */
export function toApiFilters(filters: SearchFilters, projectId: string | undefined) {
  // A range typed backwards ("from the 5th to the 1st") means the same days: the server would
  // reject a reversed interval.
  const [from, to] =
    filters.from !== undefined && filters.to !== undefined && filters.from > filters.to
      ? [filters.to, filters.from]
      : [filters.from, filters.to];
  return {
    ...(projectId === undefined ? {} : { projectId }),
    ...(filters.channel === undefined ? {} : { channelIds: filters.channel }),
    ...(filters.author === undefined ? {} : { authorId: filters.author }),
    ...(from === undefined ? {} : { from: startOfDay(from) }),
    ...(to === undefined ? {} : { to: startOfDay(to, 1) }),
  };
}

export function hasSearchFilters(filters: SearchFilters): boolean {
  return SEARCH_FILTER_KEYS.some((key) => filters[key] !== undefined);
}
