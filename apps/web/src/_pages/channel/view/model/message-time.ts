const formatter = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** Message timestamp in the channel feed: date and minute in the viewer's local time zone. */
export function formatMessageTime(iso: string): string {
  return formatter.format(new Date(iso));
}
