import { mentionedUserIds } from '@app/contracts';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { messagePlainText } from './message-plain-text.js';

/**
 * The current names of the people mentioned in `bodies`, by user id, in one query. Only people of
 * `workspaceId`, deactivated ones included: a body can hold any typed `<@uuid>`, and the name of a
 * stranger or of a person removed from the workspace must not be told (UL-846).
 */
export async function findMentionNames(
  prisma: Pick<PrismaService, 'user'>,
  workspaceId: string,
  bodies: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(bodies.flatMap((body) => mentionedUserIds(body)))];
  if (ids.length === 0) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: ids }, workspaceMemberships: { some: { workspaceId } } },
    select: { id: true, name: true },
  });
  return new Map(users.map(({ id, name }) => [id, name]));
}

/**
 * The plain text of a message for a reader: the stored `bodyText`, projected again with names
 * only when the message mentions someone who has one.
 */
export function namedPlainText(
  body: string,
  bodyText: string,
  names: ReadonlyMap<string, string>,
): string {
  if (!mentionedUserIds(body).some((id) => names.has(id))) return bodyText;
  return messagePlainText(body, { mentionName: (id) => names.get(id) });
}
