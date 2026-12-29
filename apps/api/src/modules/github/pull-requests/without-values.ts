/** Prisma's messages can print the values of a query, and this error is logged and stored. */
export async function withoutValues<T>(query: () => Promise<T>): Promise<T> {
  try {
    return await query();
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    // No `cause`: whoever prints this error would print that one's values with it.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `Pull request event not saved: ${name}${typeof code === 'string' ? ` ${code}` : ''}`,
    );
  }
}
