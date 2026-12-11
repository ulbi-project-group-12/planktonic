import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import type { DownloadEnvironment } from '../api/download-attachment';
import { MessageAttachments } from './message-attachments';

const attachment = {
  fileId: '019a8f00-0000-7000-8000-000000000401',
  name: 'report.pdf',
  mime: 'application/pdf',
  size: 1572864,
  status: 'READY' as const,
  width: null,
  height: null,
};

describe('MessageAttachments download (UL-264)', () => {
  it('downloads a file through a fresh link on click', async () => {
    const environment = {
      fetchLink: vi.fn<DownloadEnvironment['fetchLink']>(() =>
        Promise.resolve({ url: 'https://files.example.test/signed' }),
      ),
      openTab: vi.fn<DownloadEnvironment['openTab']>(() => null),
      navigate: vi.fn<DownloadEnvironment['navigate']>(),
    };
    renderWithIntl(
      <MessageAttachments attachments={[attachment]} downloadEnvironment={environment} />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Download report.pdf' }));

    await waitFor(() => {
      expect(environment.navigate).toHaveBeenCalledWith('https://files.example.test/signed');
    });
    expect(environment.fetchLink).toHaveBeenCalledWith(attachment.fileId);
  });
});
