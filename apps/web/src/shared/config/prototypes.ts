/**
 * Whether the internal prototype and demo routes (/prototype, /api-demo,
 * /prototype/virtualization) are served (UL-471). They are test stands, not product pages.
 *
 * `ENABLE_PROTOTYPES`: `true`/`1` turns them on, `false`/`0` off. Unset or empty means on under
 * `next dev` only: staging and production run the same built image (NODE_ENV=production), so a
 * built app serves them only where the stack's env sets the flag (staging does, prod does not).
 * Any other value is off, so a typo never exposes them.
 */
export function isPrototypesEnabled(
  flag: string | undefined,
  nodeEnv: string | undefined,
): boolean {
  const value = flag?.trim().toLowerCase() ?? '';
  if (value === '') return nodeEnv === 'development';
  return value === 'true' || value === '1';
}
