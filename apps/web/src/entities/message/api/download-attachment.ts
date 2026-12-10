import { isInlineFileType } from '@app/contracts';
import { filesDownload } from '@/shared/api';

/** What a download needs from the browser and the api; replaced in tests. */
export interface DownloadEnvironment {
  /**
   * A short presigned GET of the file: the api checks the rights on every call (UL-264).
   * `attachment` forces the save dialog, even for an image (UL-269).
   */
  fetchLink: (fileId: string, as?: 'attachment') => Promise<{ url: string }>;
  /** A new tab, opened before the request so the popup blocker still sees the click. */
  openTab: () => Window | null;
  /** Navigates the current tab: an attachment downloads and the app stays on screen. */
  navigate: (url: string) => void;
}

const browser: DownloadEnvironment = {
  fetchLink: (fileId, as) => filesDownload(fileId, as === undefined ? undefined : { as }),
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

/**
 * Saves the original of a file, an image included (UL-269, the lightbox's "Download original").
 * The link is signed with `Content-Disposition: attachment`, so following it saves the file and
 * the app stays on screen; `<a download>` would be ignored for the S3 origin.
 */
export async function downloadOriginal(
  fileId: string,
  environment: DownloadEnvironment = browser,
): Promise<void> {
  const { url } = await environment.fetchLink(fileId, 'attachment');
  environment.navigate(url);
}
