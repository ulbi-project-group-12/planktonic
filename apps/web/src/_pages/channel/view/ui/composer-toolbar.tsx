import { useTranslations } from 'next-intl';
import { Bold, Code, Link, List } from 'lucide-react';
import { cn } from '@/shared/lib';
import { Button, Tooltip } from '@/shared/ui';
import type { MarkdownFormat } from '../model/markdown-format';

interface ComposerToolbarProps {
  disabled?: boolean;
  activeFormat?: MarkdownFormat | null;
  onFormat: (format: MarkdownFormat) => void;
  className?: string;
}

const toolbarItems = [
  {
    format: 'bold' as const,
    icon: Bold,
    labelKey: 'bold' as const,
    tooltipKey: 'boldTooltip' as const,
  },
  {
    format: 'list' as const,
    icon: List,
    labelKey: 'list' as const,
    tooltipKey: 'listTooltip' as const,
  },
  {
    format: 'link' as const,
    icon: Link,
    labelKey: 'link' as const,
    tooltipKey: 'linkTooltip' as const,
  },
  {
    format: 'code' as const,
    icon: Code,
    labelKey: 'code' as const,
    tooltipKey: 'codeTooltip' as const,
  },
];

export function ComposerToolbar({
  disabled,
  activeFormat,
  onFormat,
  className,
}: ComposerToolbarProps) {
  const t = useTranslations('chat.composer');

  return (
    <div
      role="toolbar"
      aria-label={t('toolbar')}
      className={cn('flex items-center gap-1 px-2 py-1.5', className)}
    >
      {toolbarItems.map(({ format, icon: Icon, labelKey, tooltipKey }) => {
        const isActive = activeFormat === format;
        return (
          <Tooltip key={format} content={t(tooltipKey)}>
            <Button
              type="button"
              size="icon"
              variant={isActive ? 'subtle' : 'secondary'}
              palette={isActive ? 'primary' : undefined}
              disabled={disabled}
              aria-label={t(labelKey)}
              aria-pressed={isActive}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                onFormat(format);
              }}
            >
              <Icon />
            </Button>
          </Tooltip>
        );
      })}
    </div>
  );
}
