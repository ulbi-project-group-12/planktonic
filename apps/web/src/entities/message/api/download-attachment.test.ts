import { describe, expect, it, vi } from 'vitest';
import {
  type DownloadEnvironment,
  downloadAttachment,
  downloadOriginal,
} from './download-attachment';

const FILE = '019a8f00-0000-7000-8000-000000000401';

function environment(overrides: Partial<DownloadEnvironment> = {}) {
  return {
    fetchLink: vi.fn<DownloadEnvironment['fetchLink']>(() =>
      Promise.resolve({ url: 'https://files.example.test/signed' }),
    ),
    openTab: vi.fn<DownloadEnvironment['openTab']>(() => null),
    navigate: vi.fn<DownloadEnvironment['navigate']>(),
    ...overrides,
  };
}

function fakeTab() {
  return { opener: {}, location: { href: '' }, close: vi.fn() } as unknown as Window & {
    close: ReturnType<typeof vi.fn>;
  };
}

describe('downloadAttachment (UL-264)', () => {
  it('asks the api for a fresh link and follows it in place for a non-image', async () => {
    const env = environment();
    await downloadAttachment({ fileId: FILE, mime: 'application/pdf' }, env);
    expect(env.fetchLink).toHaveBeenCalledWith(FILE);
    expect(env.openTab).not.toHaveBeenCalled();
    expect(env.navigate).toHaveBeenCalledWith('https://files.example.test/signed');
  });

  it('opens a raster image in a tab opened before the request', async () => {
    const tab = fakeTab();
    const env = environment({ openTab: vi.fn(() => tab) });
    await downloadAttachment({ fileId: FILE, mime: 'image/png' }, env);
    expect(env.openTab).toHaveBeenCalledTimes(1);
    expect(tab.location.href).toBe('https://files.example.test/signed');
    expect(tab.opener).toBeNull();
    expect(env.navigate).not.toHaveBeenCalled();
  });

  it('treats an SVG like any other file, never inline', async () => {
    const env = environment();
    await downloadAttachment({ fileId: FILE, mime: 'image/svg+xml' }, env);
    expect(env.openTab).not.toHaveBeenCalled();
    expect(env.navigate).toHaveBeenCalled();
  });

  it('closes the tab and passes the error on when the api refuses', async () => {
    const tab = fakeTab();
    const refusal = new Error('403');
    const env = environment({
      openTab: vi.fn(() => tab),
      fetchLink: vi.fn(() => Promise.reject(refusal)),
    });
    await expect(downloadAttachment({ fileId: FILE, mime: 'image/png' }, env)).rejects.toBe(
      refusal,
    );
    expect(tab.close).toHaveBeenCalled();
    expect(env.navigate).not.toHaveBeenCalled();
  });
});

describe('downloadOriginal (UL-269)', () => {
  it('asks for an attachment link even for an image and follows it in place', async () => {
    const env = environment();
    await downloadOriginal(FILE, env);
    expect(env.fetchLink).toHaveBeenCalledWith(FILE, 'attachment');
    expect(env.navigate).toHaveBeenCalledWith('https://files.example.test/signed');
    expect(env.openTab).not.toHaveBeenCalled();
  });
});
