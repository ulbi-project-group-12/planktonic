'use client';

import { Check, ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ProjectListMembers200ItemRole } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Dropdown, DropdownContent, DropdownItem, DropdownTrigger } from '@/shared/ui';

const PROJECT_ROLES = [
  'ADMIN',
  'MEMBER',
] as const satisfies readonly ProjectListMembers200ItemRole[];

interface ProjectMemberRoleSelectProps {
  /** Whose role this is — part of the button name, so a screen reader tells the rows apart. */
  memberName: string;
  role: ProjectListMembers200ItemRole;
  /** Another role change is already in flight. */
  disabled: boolean;
  onSelect: (role: ProjectListMembers200ItemRole) => void;
}

/**
 * Role chip with a dropdown between ADMIN and MEMBER (UL-573), after the workspace members
 * pattern but without OWNER or ownership transfer. No optimistic flip: the row updates when
 * the invalidated list comes back from the server.
 */
export function ProjectMemberRoleSelect({
  memberName,
  role,
  disabled,
  onSelect,
}: ProjectMemberRoleSelectProps) {
  const t = useTranslations('members');
  const tProject = useTranslations('members.project');
  return (
    <Dropdown>
      <DropdownTrigger>
        <button
          type="button"
          // Not `disabled`: the focus returns here from the menu and must not fall to the page.
          aria-disabled={disabled || undefined}
          aria-label={tProject('roleButton', { role: t(`roles.${role}`), name: memberName })}
          className={cn(
            'inline-flex h-6 items-center gap-1 rounded-full bg-sunken px-2.5 text-micro font-bold',
            'text-fg-secondary transition-colors hover:text-fg-primary',
            'aria-disabled:cursor-default aria-disabled:opacity-60',
          )}
        >
          {t(`roles.${role}`)}
          <ChevronDown className="size-3" aria-hidden />
        </button>
      </DropdownTrigger>
      <DropdownContent align="end" className="w-52">
        {PROJECT_ROLES.map((option) => {
          const current = option === role;
          return (
            <DropdownItem
              key={option}
              className={cn(
                current && 'bg-brand-subtle font-bold text-brand-text',
                'justify-between',
              )}
              onSelect={() => {
                if (!current) onSelect(option);
              }}
            >
              {t(`roles.${option}`)}
              {current ? (
                <>
                  <span className="sr-only">{tProject('currentRole')}</span>
                  <Check className="size-3.5" aria-hidden />
                </>
              ) : null}
            </DropdownItem>
          );
        })}
      </DropdownContent>
    </Dropdown>
  );
}
