import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import type { ComposerUpload } from '../model/file-uploads';
import { ComposerAttachments } from './composer-attachments';

const uploading: ComposerUpload = {
  localId: 'a',
  name: 'video.mp4',
  size: 20 * 1024 * 1024,
  status: 'uploading',
  progress: 40,
};

describe('ComposerAttachments (UL-270)', () => {
  it('shows the percent and a progress bar while a file uploads', () => {
    renderWithIntl(<ComposerAttachments uploads={[uploading]} onRemove={vi.fn()} />);

    expect(screen.getByText('Uploading 40%')).toBeInTheDocument();
    const bar = screen.getByRole('progressbar', { name: 'Upload of video.mp4' });
    expect(bar).toHaveAttribute('aria-valuenow', '40');
  });

  it('removes a file with a button at least 24 px wide', async () => {
    const onRemove = vi.fn();
    renderWithIntl(<ComposerAttachments uploads={[uploading]} onRemove={onRemove} />);

    const remove = screen.getByRole('button', { name: /video\.mp4/ });
    expect(remove.className).toMatch(/size-9/);
    await userEvent.click(remove);
    expect(onRemove).toHaveBeenCalledWith('a');
  });

  it('drops the bar once the file is ready', () => {
    renderWithIntl(
      <ComposerAttachments
        uploads={[
          {
            localId: 'a',
            name: 'notes.txt',
            size: 5,
            status: 'ready',
            file: {
              id: '00000000-0000-7000-8000-00000000000f',
              channelId: '00000000-0000-7000-8000-000000000001',
              taskId: null,
              uploaderId: '00000000-0000-7000-8000-000000000002',
              name: 'notes.txt',
              size: 5,
              mime: 'text/plain',
              status: 'READY',
              createdAt: '2026-12-10T10:00:00.000Z',
            },
          },
        ]}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('Uploaded')).toBeInTheDocument();
  });
});
