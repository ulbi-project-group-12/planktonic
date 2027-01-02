import type { MessageResponse } from '@app/contracts';

/**
 * Whether a channel message is the user's own, and so never unread to them: the rule of the server's
 * counts (`isOwnForUnread` in the api). A pull request message is nobody's own (UL-1044): its author
 * is a stand-in (UL-330), and to that person it is as new as to every other reader. The server marks
 * it (UL-1137); `pullRequest` still tells for a row cached before the mark.
 */
export function isOwnForUnread(
  message: Pick<MessageResponse, 'authorId' | 'pullRequest' | 'isPullRequest'>,
  userId: string,
): boolean {
  return (
    message.isPullRequest !== true &&
    message.pullRequest === undefined &&
    message.authorId.toLowerCase() === userId.toLowerCase()
  );
}
