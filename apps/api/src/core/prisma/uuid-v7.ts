/** The smallest uuidv7 of `moment`: its first 48 bits are the Unix time in milliseconds. */
export function firstUuidV7At(moment: Date): string {
  const hex = moment.getTime().toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000000`;
}
