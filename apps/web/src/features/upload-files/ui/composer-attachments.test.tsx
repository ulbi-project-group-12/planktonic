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

describe('ComposerAttachments, the line of failed files (UL-855)', () => {
  const refused = (localId: string): ComposerUpload => ({
    localId,
    name: `${localId}.exe`,
    size: 5,
    status: 'error',
    failure: { reason: 'type', code: 'file.type_not_allowed' },
  });
  const offline: ComposerUpload = {
    localId: 'c',
    name: 'c.txt',
    size: 5,
    status: 'error',
    failure: { reason: 'network' },
  };

  it('counts and names every failed file and gives each reason once', () => {
    renderWithIntl(
      <ComposerAttachments
        uploads={[uploading, refused('b'), offline, refused('d')]}
        onRemove={vi.fn()}
        compact
      />,
    );

    const line = screen.getByTestId('failed-files');
    expect(line).toHaveTextContent('Not uploaded (3 of 4): b.exe, c.txt, d.exe');
    expect(line.textContent.match(/Files of this type cannot be uploaded\./g)).toHaveLength(1);
    expect(line).toHaveTextContent('No connection. Check the network and retry.');
    // Each row has an alert of its own: the line must not be read out as well.
    expect(line).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getAllByRole('alert')).toHaveLength(3);
  });

  it('gives the longest wait of several rate limits, whatever their order', () => {
    const limited = (localId: string, seconds: number): ComposerUpload => ({
      localId,
      name: `${localId}.txt`,
      size: 5,
      status: 'error',
      failure: { reason: 'rate_limited', retryAt: Date.now() + seconds * 1000 },
    });
    renderWithIntl(
      <ComposerAttachments
        uploads={[limited('a', 20), limited('b', 600), limited('c', -5)]}
        onRemove={vi.fn()}
        compact
      />,
    );

    const line = screen.getByTestId('failed-files');
    expect(line).toHaveTextContent(/Retry in (600|599) s\./);
    expect(line).not.toHaveTextContent('You can retry now');
  });

  it('is there only in the composer and only when a file failed', () => {
    const { unmount } = renderWithIntl(
      <ComposerAttachments uploads={[uploading]} onRemove={vi.fn()} compact />,
    );
    expect(screen.queryByTestId('failed-files')).not.toBeInTheDocument();
    unmount();

    // The task page: the list is not cut there.
    renderWithIntl(<ComposerAttachments uploads={[uploading, refused('b')]} onRemove={vi.fn()} />);
    expect(screen.queryByTestId('failed-files')).not.toBeInTheDocument();
    expect(screen.getByRole('list').className).not.toContain('overflow');
  });
});
