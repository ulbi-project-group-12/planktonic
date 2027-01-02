/** A delivery id made at `at`, as GitHub makes them: a time-based UUID (UL-1024). */
export function deliveryIdOf(at: Date): string {
  const ticks = (BigInt(at.getTime()) + 12_219_292_800_000n) * 10_000n;
  const hex = ticks.toString(16).padStart(15, '0');
  return `${hex.slice(7)}-${hex.slice(3, 7)}-1${hex.slice(0, 3)}-81ab-4c9367dc0958`;
}
