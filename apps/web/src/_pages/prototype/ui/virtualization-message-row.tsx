import { useTranslations } from 'next-intl';
import type { MessageResponse } from '@app/contracts';
import { Typography } from '@/shared/ui';

// EXPERIMENTAL (UL-188 spike): the one and only row both feeds render, so row cost is identical
// and the benchmark compares virtualization, not markup. `data-spike-seq` is the handle the
// drift recorder and the DOM-row counter use.

export function VirtualizationMessageRow({ message }: Readonly<{ message: MessageResponse }>) {
  const t = useTranslations('chat.feed');
  return (
    <div data-spike-seq={message.seq} className="border-line border-b px-4 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <Typography as="span" size="caption" color="text-muted">
          #{message.seq}
        </Typography>
        <Typography as="span" size="caption" color="text-muted">
          <time dateTime={message.createdAt}>{message.createdAt}</time>
        </Typography>
      </div>
      <Typography as="p" size="body-s" className="wrap-anywhere whitespace-pre-wrap">
        {message.deletedAt === null
          ? message.body
          : t(message.deletedByModerator ? 'deletedByAdmin' : 'deleted')}
      </Typography>
    </div>
  );
}
