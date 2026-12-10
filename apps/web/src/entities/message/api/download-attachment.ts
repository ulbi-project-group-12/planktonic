import { isInlineFileType } from '@app/contracts';
import { filesDownload } from '@/shared/api';

/** What a download needs from the browser and the api; replaced in tests. */
export interface DownloadEnvironment {
  /** A short presigned GET of the file: the api checks the rights on every call (UL-264). */
  fetchLink: (fileId: string) => Promise<{ url: string }>;
  /** A new tab, opened before the request so the popup blocker still sees the click. */
  openTab: () => Window | null;
  /** Navigates the current tab: an attachment downloads and the app stays on screen. */
  navigate: (url: string) => void;
}

const browser: DownloadEnvironment = {
  fetchLink: (fileId) => filesDownload(fileId),
  openTab: () => window.open('', '_blank'),
  navigate: (url) => {
    window.location.assign(url);
  },
};

/**
 * Downloads an attached file (UL-264). A plain `<a href>` would not carry the access token, so
 * the link is asked for on each click and used at once: it lives two minutes. A raster image
 * opens in a new tab (the api sends it inline); any other file is sent as an attachment, so
 * following the link saves it without leaving the channel.
 */
export async function downloadAttachment(
  attachment: { fileId: string; mime: string },
  environment: DownloadEnvironment = browser,
): Promise<void> {
  const tab = isInlineFileType(attachment.mime) ? environment.openTab() : null;
  try {
    const { url } = await environment.fetchLink(attachment.fileId);
    if (tab === null) {
      environment.navigate(url);
    } else {
      tab.opener = null;
      tab.location.href = url;
    }
  } catch (error) {
    tab?.close();
    throw error;
  }
}
