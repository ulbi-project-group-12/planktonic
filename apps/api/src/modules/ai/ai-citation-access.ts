import { Injectable } from '@nestjs/common';
import type { AiCitation, AiSourceType } from '@app/contracts';
import { messagePlainText } from '../messages/message-plain-text.js';
import { visibleMessageText } from '../messages/support-view.js';
import type { AiReadable } from './ai-scope-access.js';
import { AiSourcesRepository } from './ai-sources.repository.js';

/** How much of a source a citation shows. */
export const AI_CITATION_TEXT_MAX_LENGTH = 200;

/** A source as it is now, with the place whose readers may see it. */
interface CitedSource {
  place: { channelId: string } | { projectId: string };
  deleted: boolean;
  url: string;
  text: string;
}

/** By type and id. A type without an entry cannot be checked and stays closed. */
type CitedSources = Partial<Record<AiSourceType, ReadonlyMap<string, CitedSource>>>;

/**
 * Resolves stored citations for the person who reads the request, on every read (STACK §7.4): they
 * may have left the channel, and the source may have been edited or deleted since the answer.
 */
@Injectable()
export class AiCitationAccess {
  constructor(private readonly sources: AiSourcesRepository) {}

  /**
   * Reads the sources, one query per kind, and gives back what shows them to a reader. Ask for the
   * reader's rights only after this: a right lost meanwhile then hides what was read. The other way
   * round, a text written after the loss would be shown.
   */
  async load(citations: readonly AiCitation[]): Promise<(readable: AiReadable) => AiCitation[]> {
    const ids = (...types: AiSourceType[]) => [
      ...new Set(
        citations.flatMap(({ sourceType, sourceId }) =>
          sourceId !== undefined && types.includes(sourceType) ? [sourceId] : [],
        ),
      ),
    ];
    const [messages, tasks, decisions] = await Promise.all([
      // The id of a standup answer is the id of the message that shows it.
      this.messages(ids('MESSAGE', 'STANDUP_ANSWER')),
      this.tasks(ids('TASK')),
      this.decisions(ids('DECISION')),
    ]);
    const sources: CitedSources = {
      MESSAGE: messages,
      STANDUP_ANSWER: messages,
      TASK: tasks,
      DECISION: decisions,
    };
    return (readable) => citations.map((citation) => shown(citation, sources, readable));
  }

  private async messages(ids: string[]): Promise<Map<string, CitedSource>> {
    const rows = ids.length === 0 ? [] : await this.sources.findCitedMessages(ids);
    return new Map(
      rows.map((row) => {
        const thread = row.parentId === null ? '' : `&thread=${row.parentId}`;
        // A forwarded copy without a note says only what it forwards (UL-200).
        const text =
          row.bodyText.trim() === '' && row.forwardedFromId !== null
            ? messagePlainText(row.forwardedBody ?? '')
            : row.bodyText;
        return [
          row.id,
          {
            place: { channelId: row.channelId },
            deleted: row.deletedAt !== null,
            url: `/workspaces/${row.channel.workspace.slug}/channels/${row.channelId}?message=${row.id}${thread}`,
            text: visibleMessageText(row.kind, text),
          },
        ];
      }),
    );
  }

  private async tasks(ids: string[]): Promise<Map<string, CitedSource>> {
    const rows = ids.length === 0 ? [] : await this.sources.findCitedTasks(ids);
    return new Map(
      rows.map(({ id, projectId, number, title, project }) => [
        id,
        {
          place: { projectId },
          deleted: false,
          url: `${projectPath(project)}/tasks/${project.key}-${String(number)}`,
          text: title,
        },
      ]),
    );
  }

  private async decisions(ids: string[]): Promise<Map<string, CitedSource>> {
    const rows = ids.length === 0 ? [] : await this.sources.findCitedDecisions(ids);
    return new Map(
      rows.map(({ id, projectId, title, project }) => [
        id,
        {
          place: { projectId },
          deleted: false,
          url: `${projectPath(project)}/decisions#decision-${id}`,
          text: title,
        },
      ]),
    );
  }
}

const projectPath = ({ key, workspace }: { key: string; workspace: { slug: string } }) =>
  `/workspaces/${workspace.slug}/projects/${key}`;

/** Only an open source is named by its id; the others keep the number and the type. */
function shown(
  { n, sourceType, sourceId }: AiCitation,
  sources: CitedSources,
  { channelIds, projectIds }: AiReadable,
): AiCitation {
  const known = sources[sourceType];
  if (sourceId === undefined || known === undefined) return { n, sourceType, state: 'NO_ACCESS' };
  const source = known.get(sourceId);
  // Its place is not known any more. An answer is shown only to who reads every place it was written
  // from (`AiRequestsService.view`), so this tells nothing of a closed one.
  if (source === undefined) return { n, sourceType, state: 'DELETED' };
  const { place, deleted, url, text } = source;
  const open =
    'channelId' in place ? channelIds.has(place.channelId) : projectIds.has(place.projectId);
  // Of a closed place not even the deletion is told.
  if (!open) return { n, sourceType, state: 'NO_ACCESS' };
  if (deleted) return { n, sourceType, state: 'DELETED' };
  return {
    n,
    sourceType,
    sourceId,
    state: 'AVAILABLE',
    url,
    text: text.slice(0, AI_CITATION_TEXT_MAX_LENGTH).toWellFormed(),
  };
}
