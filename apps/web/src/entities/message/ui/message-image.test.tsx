import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { MessageAttachment } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { markFileSettled } from '../api/file-links';
import type { DownloadEnvironment } from '../api/download-attachment';
import { MessageAttachments } from './message-attachments';
import { imageBox, IMAGE_MAX_HEIGHT, IMAGE_MAX_WIDTH } from './message-image';

const image = (n: number, overrides: Partial<MessageAttachment> = {}): MessageAttachment => ({
  fileId: `019a8f00-0000-7000-8000-${n.toString(16).padStart(12, '0')}`,
  name: `photo-${String(n)}.jpg`,
  mime: 'image/jpeg',
  size: 200_000,
  status: 'READY',
  width: 1600,
  height: 1200,
  ...overrides,
});

function signs(calls: string[][]) {
  server.use(
    http.post('*/api/files/sign', async ({ request }) => {
      const { ids } = (await request.json()) as { ids: string[] };
      calls.push(ids);
      return HttpResponse.json({
        files: ids.map((id) => ({
          id,
          status: 'signed',
          url: `https://files.example.test/${id}/original`,
          thumbUrl: `https://files.example.test/${id}/thumb_320.webp`,
          previewUrl: `https://files.example.test/${id}/preview_1280.webp`,
        })),
        expiresAt: '2026-12-10T10:10:00.000Z',
      });
    }),
  );
}

describe('imageBox (UL-267)', () => {
  it('scales a large image down into the box, keeping its proportions', () => {
    expect(imageBox(1600, 1200)).toEqual({
      width: `${String(IMAGE_MAX_HEIGHT * (4 / 3) > IMAGE_MAX_WIDTH ? IMAGE_MAX_WIDTH : Math.round(IMAGE_MAX_HEIGHT * (4 / 3)))}px`,
      maxWidth: '100%',
      aspectRatio: '1600 / 1200',
    });
    expect(imageBox(400, 4000).width).toBe(
      `${String(Math.round(400 * (IMAGE_MAX_HEIGHT / 4000)))}px`,
    );
  });

  it('never scales a small image up', () => {
    expect(imageBox(100, 50)).toEqual({
      width: '100px',
      maxWidth: '100%',
      aspectRatio: '100 / 50',
    });
  });

  it('reserves a 4:3 box while the size is unknown', () => {
    expect(imageBox(null, null)).toMatchObject({ aspectRatio: '240 / 180', width: '240px' });
  });
});

describe('MessageAttachments images (UL-267)', () => {
  it('signs the links of all images on screen with one request and shows the previews', async () => {
    const calls: string[][] = [];
    signs(calls);
    renderWithApi(
      <MessageAttachments
        attachments={[image(1), image(2), { ...image(3), mime: 'application/pdf', name: 'a.pdf' }]}
      />,
    );

    const first = await screen.findByAltText('photo-1.jpg');
    expect(first).toHaveAttribute('src', expect.stringContaining('/thumb_320.webp'));
    expect(first.getAttribute('srcset')).toContain('preview_1280.webp 1280w');
    await screen.findByAltText('photo-2.jpg');
    expect(calls).toEqual([[image(1).fileId, image(2).fileId]]);
  });

  it('reserves the box before the picture arrives and keeps it when it loads', async () => {
    signs([]);
    renderWithApi(<MessageAttachments attachments={[image(1)]} />);

    const box = screen.getByTestId('message-image-box');
    const reserved = box.getAttribute('style');
    expect(box).toHaveStyle({ aspectRatio: '1600 / 1200', maxWidth: '100%' });

    const picture = await screen.findByAltText('photo-1.jpg');
    expect(box.getAttribute('style')).toBe(reserved);
    fireEvent.load(picture);
    expect(box.getAttribute('style')).toBe(reserved);
    // The picture fills the box instead of sizing it.
    expect(picture.className).toContain('absolute');
  });

  it('shows a placeholder of the same size while the file is not READY, and asks for no link', async () => {
    const calls: string[][] = [];
    signs(calls);
    renderWithApi(<MessageAttachments attachments={[image(1, { status: 'PENDING' })]} />);

    const box = screen.getByTestId('message-image-box');
    expect(box).toHaveStyle({ aspectRatio: '1600 / 1200' });
    expect(screen.getByText('Preparing preview…')).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
  });

  it('shows a REJECTED image as unavailable in the same box', () => {
    renderWithApi(<MessageAttachments attachments={[image(1, { status: 'REJECTED' })]} />);
    const box = screen.getByTestId('message-image-box');
    expect(box).toHaveStyle({ aspectRatio: '1600 / 1200' });
    expect(box).toHaveTextContent('Image photo-1.jpg is unavailable');
  });

  it('asks for a new link when the picture fails to load (the link expired)', async () => {
    const calls: string[][] = [];
    signs(calls);
    renderWithApi(<MessageAttachments attachments={[image(1)]} />);

    fireEvent.error(await screen.findByAltText('photo-1.jpg'));

    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
  });
});

describe('ImageLightbox (UL-269)', () => {
  function environment() {
    return {
      fetchLink: vi.fn<DownloadEnvironment['fetchLink']>(() =>
        Promise.resolve({ url: 'https://files.example.test/original?attachment' }),
      ),
      openTab: vi.fn(() => null),
      navigate: vi.fn(),
    };
  }

  async function open(downloadEnvironment = environment()) {
    const user = userEvent.setup();
    signs([]);
    renderWithApi(
      <MessageAttachments attachments={[image(1)]} downloadEnvironment={downloadEnvironment} />,
    );
    const preview = screen.getByRole('button', { name: 'Open image photo-1.jpg' });
    await user.click(preview);
    const dialog = await screen.findByRole('dialog', { name: 'photo-1.jpg' });
    return { user, preview, dialog, downloadEnvironment };
  }

  it('shows preview_1280 over the feed, with a loading state until it loads', async () => {
    const { dialog } = await open();

    const large = await within(dialog).findByAltText('photo-1.jpg');
    expect(large).toHaveAttribute('src', expect.stringContaining('/preview_1280.webp'));
    expect(within(dialog).getByLabelText('Loading')).toBeInTheDocument();
    fireEvent.load(large);
    expect(within(dialog).queryByLabelText('Loading')).toBeNull();
  });

  it('closes on Escape and gives the focus back to the preview', async () => {
    const { user, preview } = await open();

    await user.keyboard('{Escape}');

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await waitFor(() => {
      expect(preview).toHaveFocus();
    });
  });

  it('closes with the close button', async () => {
    const { user, dialog, preview } = await open();

    const [close] = within(dialog).getAllByRole('button', { name: 'Close' });
    expect(close).toBeDefined();
    await user.click(close!);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await waitFor(() => {
      expect(preview).toHaveFocus();
    });
  });

  it('closes on a click outside the picture', async () => {
    const { user } = await open();

    const overlay = document.querySelector<HTMLElement>('[data-slot="modal-overlay"]');
    expect(overlay).not.toBeNull();
    await user.click(overlay!);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('downloads the original as an attachment, never opening a tab', async () => {
    const { user, dialog, downloadEnvironment } = await open();

    await user.click(within(dialog).getByRole('button', { name: 'Download original' }));

    await waitFor(() => {
      expect(downloadEnvironment.navigate).toHaveBeenCalledWith(
        'https://files.example.test/original?attachment',
      );
    });
    expect(downloadEnvironment.fetchLink).toHaveBeenCalledWith(image(1).fileId, 'attachment');
    expect(downloadEnvironment.openTab).not.toHaveBeenCalled();
  });

  it('says so when the picture fails to load and keeps "Download original"', async () => {
    const { dialog } = await open();

    fireEvent.error(await within(dialog).findByAltText('photo-1.jpg'));

    expect(within(dialog).getByText(/could not be loaded/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Download original' })).toBeEnabled();
  });
});

describe('MessageImage on file:ready (UL-268)', () => {
  it('turns a PENDING placeholder into the preview, in a box of the real size', async () => {
    const calls: string[][] = [];
    signs(calls);
    const pending = image(1, { status: 'PENDING', width: null, height: null });
    const { queryClient } = renderWithApi(<MessageAttachments attachments={[pending]} />);
    expect(screen.getByText('Preparing preview…')).toBeInTheDocument();
    expect(screen.getByTestId('message-image-box')).toHaveStyle({ aspectRatio: '240 / 180' });

    // The cached row may still say PENDING (the event came first): the record by file id wins.
    act(() => {
      markFileSettled(queryClient, pending.fileId, { status: 'READY', width: 900, height: 1600 });
    });

    const picture = await screen.findByAltText('photo-1.jpg');
    expect(picture).toHaveAttribute('src', expect.stringContaining('/thumb_320.webp'));
    expect(screen.getByTestId('message-image-box')).toHaveStyle({ aspectRatio: '900 / 1600' });
    expect(calls).toEqual([[pending.fileId]]);
  });

  it('shows a PENDING image as unavailable once it is recorded REJECTED', async () => {
    const pending = image(1, { status: 'PENDING' });
    const { queryClient } = renderWithApi(<MessageAttachments attachments={[pending]} />);
    act(() => {
      markFileSettled(queryClient, pending.fileId, { status: 'REJECTED' });
    });
    // The query cache notifies its observers on a scheduled tick, after act() returns.
    await waitFor(() => {
      expect(screen.getByTestId('message-image-box')).toHaveTextContent(
        'Image photo-1.jpg is unavailable',
      );
    });
  });

  it('cannot be opened while the preview is being made', () => {
    const environment = {
      fetchLink: vi.fn(() => Promise.resolve({ url: 'https://files.example.test/get' })),
      openTab: vi.fn(() => null),
      navigate: vi.fn(),
    };
    renderWithApi(
      <MessageAttachments
        attachments={[image(1, { status: 'PENDING' })]}
        downloadEnvironment={environment}
      />,
    );
    const box = screen.getByRole('button', { name: 'Open image photo-1.jpg' });
    expect(box).toBeDisabled();
    fireEvent.click(box);
    expect(environment.openTab).not.toHaveBeenCalled();
    expect(environment.fetchLink).not.toHaveBeenCalled();
  });
});
