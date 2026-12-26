import { ActorContext } from '../../core/access/actor-context.js';
import type { MessageKind } from '../../generated/prisma/client.js';

const HIDDEN = 'Not shown in a support session.';

/**
 * Whether this request may not read the text of such a message (UL-330): a pull request message
 * holds the data of a connected repository, which a support session never sees (ADR-0011 §1),
 * although it reads the other messages of a PUBLIC channel. Every other reader of the message may.
 */
export const hidesMessageText = (kind: MessageKind): boolean =>
  kind === 'GITHUB' && ActorContext.isImpersonating();

/** The text of a message as this request may see it. */
export const visibleMessageText = (kind: MessageKind, text: string): string =>
  hidesMessageText(kind) ? HIDDEN : text;
