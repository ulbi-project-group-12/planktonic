function yearIn(date: Date): string {
  return new Intl.DateTimeFormat('en-US', { year: 'numeric' }).format(date);
}

/** "27 ноября в 14:32"; the year appears only when it differs from `now`'s. */
export function formatInviteExpiresAt(iso: string, now: Date): string {
  const date = new Date(iso);
  const withYear = yearIn(date) !== yearIn(now);
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'long',
    ...(withYear ? { year: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}
