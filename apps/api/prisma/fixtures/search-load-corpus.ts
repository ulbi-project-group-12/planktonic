// The text corpus of the search load seed and measurement (UL-368): one vocabulary, one PRNG, so
// the seed writes messages the measured queries can find, and both are the same on every run.

/** Deterministic PRNG (mulberry32): the same sequence for the same seed on every run. */
export function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fixed id and name of the n-th search load channel, n from 1 (at most 99). */
export function searchLoadChannel(n: number): { id: string; name: string } {
  const nn = String(n).padStart(2, '0');
  return { id: `00000000-0000-7000-8368-0000000000${nn}`, name: `search-load-${nn}` };
}

export function pick<T>(rng: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  if (item === undefined) throw new Error('pick from an empty list');
  return item;
}

/**
 * Russian work words in several forms each, so stemming has something to fold. The first form of
 * each group is the one queries use; messages use any of them.
 */
export const RUSSIAN_WORDS: readonly (readonly string[])[] = [
  ['задача', 'задачи', 'задачу', 'задачей', 'задачам'],
  ['релиз', 'релиза', 'релизу', 'релизом', 'релизы'],
  ['миграция', 'миграции', 'миграцию', 'миграций'],
  ['деплой', 'деплоя', 'деплою', 'деплоем'],
  ['ошибка', 'ошибки', 'ошибку', 'ошибкой', 'ошибок'],
  ['ревью', 'ревьюер', 'ревьюера'],
  ['ветка', 'ветки', 'ветку', 'веткой'],
  ['база', 'базы', 'базу', 'базой'],
  ['сервер', 'сервера', 'серверу', 'серверов'],
  ['клиент', 'клиента', 'клиенту', 'клиентов'],
  ['запрос', 'запроса', 'запросу', 'запросов'],
  ['индекс', 'индекса', 'индексу', 'индексов'],
  ['тест', 'теста', 'тесты', 'тестов'],
  ['сборка', 'сборки', 'сборку', 'сборкой'],
  ['созвон', 'созвона', 'созвоне'],
  ['дизайн', 'дизайна', 'дизайну'],
  ['макет', 'макета', 'макеты'],
  ['спринт', 'спринта', 'спринте'],
  ['оценка', 'оценки', 'оценку'],
  ['поиск', 'поиска', 'поиску'],
  ['канал', 'канала', 'каналы', 'каналов'],
  ['сообщение', 'сообщения', 'сообщений'],
  ['уведомление', 'уведомления', 'уведомлений'],
  ['доступ', 'доступа', 'доступу'],
  ['права', 'прав', 'правами'],
  ['таймаут', 'таймаута', 'таймауты'],
  ['откат', 'отката', 'откатом'],
  ['лимит', 'лимита', 'лимиты'],
  ['кэш', 'кэша', 'кэшем'],
  ['очередь', 'очереди', 'очередью'],
];

export const ENGLISH_WORDS: readonly string[] = [
  'deploy',
  'deployed',
  'deploying',
  'release',
  'migration',
  'rollback',
  'staging',
  'production',
  'review',
  'reviewer',
  'branch',
  'merge',
  'conflict',
  'pipeline',
  'build',
  'test',
  'flaky',
  'timeout',
  'latency',
  'index',
  'query',
  'cache',
  'queue',
  'worker',
  'socket',
  'reconnect',
  'token',
  'session',
  'cursor',
  'pagination',
  'feed',
  'channel',
  'thread',
  'mention',
  'standup',
  'decision',
  'estimate',
  'sprint',
  'backlog',
  'design',
  'mockup',
  'avatar',
  'upload',
  'storage',
  'metrics',
  'alert',
  'incident',
  'postmortem',
  'hotfix',
  'regression',
];

/** Identifiers developers paste: found by the trigram fallback from a part of them. */
export const IDENTIFIERS: readonly string[] = [
  'useConnectionStore',
  'MessageRepository',
  'listReadableChannelIds',
  'SearchService',
  'createChannelInvite',
  'useInfiniteMessages',
  'TaskStatusBadge',
  'refreshAccessToken',
  'markChannelRead',
  'NotificationDispatcher',
  'GithubWebhookHandler',
  'StandupScheduler',
  'DecisionTimeline',
  'AttachmentUploader',
  'WorkspaceSwitcher',
  'useUnreadWindow',
];

/** Words seen in at most a handful of messages: the selective end of the query mix. */
export const RARE_WORDS: readonly string[] = [
  'квартальный',
  'регламент',
  'инвентаризация',
  'аттестация',
  'ретроспектива',
  'кворум',
  'escrow',
  'idempotency',
  'backpressure',
  'tombstone',
  'quarantine',
  'watermark',
  'checksum',
  'bisect',
  'flamegraph',
  'heapdump',
];

const FILLER = [
  'и',
  'но',
  'потом',
  'сегодня',
  'завтра',
  'уже',
  'ещё',
  'после',
  'перед',
  'вместе с',
  'the',
  'and',
  'then',
  'today',
  'tomorrow',
  'after',
  'before',
  'with',
];

function russian(rng: () => number): string {
  return pick(rng, pick(rng, RUSSIAN_WORDS));
}

function sentence(rng: () => number): string {
  const words: string[] = [];
  const length = 4 + Math.floor(rng() * 10);
  for (let i = 0; i < length; i++) {
    const roll = rng();
    if (roll < 0.45) words.push(russian(rng));
    else if (roll < 0.75) words.push(pick(rng, ENGLISH_WORDS));
    else if (roll < 0.8) words.push(pick(rng, IDENTIFIERS));
    else if (roll < 0.97) words.push(pick(rng, FILLER));
    else words.push(String(Math.floor(rng() * 1000)));
  }
  return `${words.join(' ')}.`;
}

/**
 * One message body: one to four sentences, sometimes with Markdown (code, a link, a list) so the
 * plain-text projection has work to do, and rarely a rare word. Every body differs.
 */
export function corpusMessage(rng: () => number, index: number): string {
  const sentences = Array.from({ length: 1 + Math.floor(rng() * 4) }, () => sentence(rng));
  if (rng() < 0.002) sentences.push(`${pick(rng, RARE_WORDS)} #${String(index)}.`);
  const roll = rng();
  if (roll < 0.05) sentences.push(`\`${pick(rng, IDENTIFIERS)}()\``);
  else if (roll < 0.08)
    sentences.push(`[${russian(rng)}](https://tracker.example.invalid/${String(index)})`);
  else if (roll < 0.1) return `- ${sentences.join('\n- ')}`;
  return sentences.join(' ');
}

/** A typo a stemmer does not fold: a letter dropped from the middle of the word. */
function typo(word: string): string {
  const at = Math.floor(word.length / 2);
  return word.slice(0, at) + word.slice(at + 1);
}

export interface MeasuredQuery {
  kind: 'common' | 'form' | 'rare' | 'phrase' | 'quoted' | 'typo' | 'identifier-part';
  q: string;
}

/** The 100 measured queries: the same list on every run, in a realistic mix. */
export function measuredQueries(): MeasuredQuery[] {
  const rng = mulberry32(368);
  const queries: MeasuredQuery[] = [];
  const seen = new Set<string>();
  // Distinct queries only: a repeat would run on warm buffers and flatter the percentiles.
  const add = (kind: MeasuredQuery['kind'], count: number, make: () => string) => {
    let added = 0;
    for (let attempt = 0; added < count && attempt < count * 50; attempt++) {
      const q = make();
      if (seen.has(q)) continue;
      seen.add(q);
      queries.push({ kind, q });
      added++;
    }
    if (added < count) throw new Error(`Only ${String(added)} distinct ${kind} queries`);
  };
  add('common', 25, () =>
    rng() < 0.5 ? (pick(rng, RUSSIAN_WORDS)[0] ?? 'задача') : pick(rng, ENGLISH_WORDS),
  );
  add('form', 15, () => russian(rng));
  add('rare', 10, () => pick(rng, RARE_WORDS));
  add('phrase', 20, () => `${russian(rng)} ${pick(rng, ENGLISH_WORDS)}`);
  add('quoted', 10, () => `"${pick(rng, ENGLISH_WORDS)} ${pick(rng, ENGLISH_WORDS)}"`);
  add('typo', 10, () => typo(pick(rng, RUSSIAN_WORDS)[0] ?? 'миграция'));
  add('identifier-part', 10, () => {
    const identifier = pick(rng, IDENTIFIERS);
    const start = Math.floor(rng() * 4);
    return identifier.slice(start, start + 8 + Math.floor(rng() * 5));
  });
  return queries;
}

/** Warm-up queries, none of them measured: they load the indexes, not the answers. */
export const WARMUP_QUERIES: readonly string[] = [
  'деплой staging',
  'review conflict',
  'очередь worker',
  'socket reconnect',
  'кэш latency',
  'хотфикс',
  'standup decision',
  'спринт backlog',
  'alert incident',
  'upload storage',
];

/**
 * The queries whose plans are printed: a rare word (the index must serve it), a common word (what
 * drives p95: many rows ranked and sorted) and a typo through the fallback.
 */
export const EXPLAINED_QUERIES = {
  rare: 'idempotency',
  common: 'задача',
  fallback: 'мигрция',
} as const;
