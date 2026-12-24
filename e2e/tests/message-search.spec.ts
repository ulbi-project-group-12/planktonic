import type { Page } from '@playwright/test';
import {
  feed,
  openOwnerApi,
  openOwnerBrowser,
  sendMessage,
  uniqueId,
} from '../support/channel-scenario.js';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

/**
 * UL-736: search finds a message of a private channel and opens the channel on it; a member of the
 * workspace who is not in that channel finds nothing of it. The owner, in a browser of their own, is in
 * the channel; the member (saved session) is not.
 */

/** More than a page of the feed (50), so the found message is not among the newest ones. */
const LATER_MESSAGES = 60;

/** Searches from the header field, the way a user does. */
async function search(page: Page, query: string): Promise<void> {
  await page.goto(`/workspaces/${seedWorkspace.slug}`);
  const field = page.getByRole('searchbox', { name: t('search.field.label') });
  await field.fill(query);
  await field.press('Enter');
  await expect(
    page.getByRole('heading', { level: 1, name: t('search.page.titleWithQuery', { q: query }) }),
  ).toBeVisible();
}

test('search opens a found message and shows nothing to someone outside its channel', async ({
  page: outsider,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const api = await openOwnerApi(baseURL!);
  let ownerContext: Awaited<ReturnType<typeof openOwnerBrowser>>['context'] | undefined;
  try {
    const channel = await api.createChannel('PRIVATE');
    const word = `zq${uniqueId()}`;
    const text = `The launch code is ${word}`;

    const other = await openOwnerBrowser(browser, testInfo);
    ownerContext = other.context;
    const owner = other.page;
    await owner.goto(channel.path);
    await expect(owner.getByRole('heading', { level: 1, name: channel.name })).toBeVisible();
    await sendMessage(owner, text);
    for (let index = 0; index < LATER_MESSAGES; index += 1) {
      await api.send(channel.id, `Later message ${String(index)}`);
    }

    await search(owner, word);
    const hits = owner
      .getByRole('region', { name: t('search.results.label', { q: word }) })
      .getByRole('listitem');
    await expect(hits).toHaveCount(1);
    await expect(hits).toContainText(text);
    await expect(hits).toContainText(`#${channel.name}`);
    await hits.getByRole('link', { name: t('search.result.open') }).click();

    await expect(owner).toHaveURL(new RegExp(`${channel.path}\\?aroundSeq=\\d+$`));
    await expect(owner.getByRole('heading', { level: 1, name: channel.name })).toBeVisible();
    await expect(feed(owner).getByText(text, { exact: true })).toBeInViewport();

    // Same word, same workspace, not in the channel.
    await search(outsider, word);
    await expect(outsider.getByText(t('search.results.empty', { q: word }))).toBeVisible();
    await expect(outsider.getByText(text)).toHaveCount(0);
    await expect(outsider.getByText(channel.name)).toHaveCount(0);

    // The control: their search does find the word where they may read it, and only there.
    const open = await api.createChannel('PUBLIC');
    const notice = `Public notice ${word}`;
    await api.send(open.id, notice);
    await search(outsider, word);
    const visible = outsider
      .getByRole('region', { name: t('search.results.label', { q: word }) })
      .getByRole('listitem');
    await expect(visible).toHaveCount(1);
    await expect(visible).toContainText(notice);
    await expect(visible).toContainText(`#${open.name}`);
  } finally {
    await ownerContext?.close();
    await api.dispose();
  }
});
