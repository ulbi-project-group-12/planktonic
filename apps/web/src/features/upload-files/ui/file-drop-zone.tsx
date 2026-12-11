'use client';

import { type DragEvent, type ReactNode, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Upload } from 'lucide-react';
import { cn } from '@/shared/lib';

interface FileDropZoneProps {
  /** Receives the dropped files: the same queue as the file picker, with the same checks. */
  onFiles: (files: File[]) => void;
  /** No drop zone where nothing may be attached (an archived channel, no composer). */
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}

/** Only a drag that carries files: text, links and in-page drags never show the zone. */
function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes('Files');
}

/**
 * Files dragged onto the channel area go to the composer like picked ones (UL-271). While files
 * are dragged over it, an overlay shows where to drop. `dragleave` also fires when the pointer
 * moves onto a child, so the zone counts enters and leaves instead of hiding on the first leave;
 * the overlay itself takes no pointer events. `dragover` and `drop` are cancelled, otherwise the
 * browser would open the file in the tab.
 */
export function FileDropZone({
  onFiles,
  disabled = false,
  className,
  children,
}: FileDropZoneProps) {
  const t = useTranslations('chat.composer');
  const [depth, setDepth] = useState(0);
  const active = !disabled && depth > 0;

  return (
    <div
      className={cn('relative', className)}
      data-testid="file-drop-zone"
      onDragEnter={(event) => {
        if (disabled || !carriesFiles(event)) return;
        event.preventDefault();
        setDepth((count) => count + 1);
      }}
      onDragOver={(event) => {
        if (disabled || !carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(event) => {
        if (disabled || !carriesFiles(event)) return;
        setDepth((count) => Math.max(0, count - 1));
      }}
      onDrop={(event) => {
        if (disabled || !carriesFiles(event)) return;
        event.preventDefault();
        setDepth(0);
        const files = Array.from(event.dataTransfer.files);
        if (files.length > 0) onFiles(files);
      }}
    >
      {children}
      {active ? (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-brand-primary bg-brand-subtle/90 text-brand-text"
        >
          <Upload className="size-8" aria-hidden />
          <span className="text-body-m font-bold">{t('dropFiles')}</span>
        </div>
      ) : null}
    </div>
  );
}
