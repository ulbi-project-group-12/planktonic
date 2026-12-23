'use client';

import type { WorkspaceRole } from '@app/contracts';
import { Check, ChevronDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useRef } from 'react';
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownSeparator,
  DropdownTrigger,
} from '@/shared/ui';
import { cn } from '@/shared/lib';
import { ASSIGNABLE_ROLES, type AssignableRole } from '../model/permissions';

interface MemberRoleSelectProps {
  /** Whose role this is — part of the button name, so a screen reader tells the rows apart. */
  memberName: string;
  role: WorkspaceRole;
  /** Another role change is already in flight. */
  disabled: boolean;
  onSelect: (role: AssignableRole) => void;
  /** Opens the transfer of the workspace to this member (UL-877). */
  onTransfer: () => void;
}

/**
 * The role pill of the members mockup — a neutral chip with a caret — opening a menu of
 * assignable roles: the current one highlighted with a check, and under the separator the
 * transfer of the workspace, a separate action with its own confirmation (ADR-0002 §2).
 */
export function MemberRoleSelect({
  memberName,
  role,
  disabled,
  onSelect,
  onTransfer,
}: MemberRoleSelectProps) {
  const t = useTranslations('members');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const transferChosenRef = useRef(false);
  return (
    <Dropdown>
      <DropdownTrigger>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-label={t('roster.roleButton', { role: t(`roles.${role}`), name: memberName })}
          className={cn(
            'inline-flex h-6 items-center gap-1 rounded-full bg-sunken px-2.5 text-micro font-bold',
            'text-fg-secondary transition-colors hover:text-fg-primary',
            'disabled:pointer-events-none disabled:opacity-60',
          )}
        >
          {t(`roles.${role}`)}
          <ChevronDown className="size-3" aria-hidden />
        </button>
      </DropdownTrigger>
      <DropdownContent
        align="end"
        className="w-60"
        // The window opens once the menu is gone and the button has the focus: opened from the
        // menu item, it would have no element to return the focus to.
        onCloseAutoFocus={(event) => {
          if (!transferChosenRef.current) return;
          transferChosenRef.current = false;
          event.preventDefault();
          triggerRef.current?.focus();
          onTransfer();
        }}
      >
        {ASSIGNABLE_ROLES.map((option) => {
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
                  <span className="sr-only">{t('roster.currentRole')}</span>
                  <Check className="size-3.5" aria-hidden />
                </>
              ) : null}
            </DropdownItem>
          );
        })}
        <DropdownSeparator />
        <DropdownItem
          className="h-auto py-1.5 whitespace-normal"
          onSelect={() => {
            transferChosenRef.current = true;
          }}
        >
          {t('transfer.action')}
        </DropdownItem>
      </DropdownContent>
    </Dropdown>
  );
}
