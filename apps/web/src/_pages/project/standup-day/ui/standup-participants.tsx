'use client';

import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import type { StandupParticipant, StandupParticipation } from '@/shared/api';
import { Typography } from '@/shared/ui';

/** With more people than this the lists start closed: the count is what most readers want. */
const OPEN_UP_TO = 8;

/**
 * "Answered 5 of 8" with the names (UL-374). The two lists stand one under the other and keep their
 * headings when empty: a person who answers moves from one to the other, and nothing below moves.
 */
export function StandupParticipants({ answered, pending }: StandupParticipation) {
  const t = useTranslations('project.standupDay');
  const total = answered.length + pending.length;
  const [open, setOpen] = useState(total <= OPEN_UP_TO);

  return (
    <div className="flex flex-col gap-2">
      <Typography role="status" size="body" weight="700">
        {t('answeredOf', { answered: answered.length, total })}
      </Typography>
      {total > 0 && (
        <details
          open={open}
          onToggle={(event) => {
            setOpen(event.currentTarget.open);
          }}
        >
          <summary className="w-fit cursor-pointer rounded-md outline-none focus-visible:ring-3 focus-visible:ring-brand-ring">
            {t('whoAnswered')}
          </summary>
          <div className="flex flex-col gap-3 pt-2">
            <People title={t('answeredList')} people={answered} />
            <People title={t('pendingList')} people={pending} />
          </div>
        </details>
      )}
    </div>
  );
}

function People({ title, people }: { title: string; people: readonly StandupParticipant[] }) {
  const id = useId();
  return (
    <div>
      <Typography as="h3" color="text-secondary" id={id}>
        {title}
      </Typography>
      <ul aria-labelledby={id} className="pl-4">
        {people.map((person) => (
          <li key={person.id} className="wrap-anywhere">
            {person.name}
          </li>
        ))}
      </ul>
    </div>
  );
}
