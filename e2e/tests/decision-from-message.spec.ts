import type { Page } from '@playwright/test';
import {
  chooseMessageAction,
  feed,
  messageRow,
  openOwnerApi,
  openOwnerBrowser,
  PROJECT_KEY,
  uniqueId,
} from '../support/channel-scenario.js';
import { t } from '../support/messages.js';
import { seedUsers, seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

/**
 * UL-737: a message saved as a decision is in the project's decisions, where a second member finds
 * it and follows its link back to the message. The member (saved session) saves, the owner reads.
 */

const DECISIONS_PATH = `/workspaces/${seedWorkspace.slug}/projects/${PROJECT_KEY}/decisions`;
/**
 * Enough to push the source off the screen, few enough to keep it in the newest page of the feed
 * (50): an older source takes another path (message-link.spec.ts).
 */
const LATER_MESSAGES = 40;

/** The card of one decision; the list of the seed project keeps those of other runs. */
function decisionCard(page: Page, title: string) {
  return page
    .getByRole('list', { name: t('project.decisions.list.title') })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) });
}

test('a message saved as a decision is listed with a link back to it', async ({
  page: member,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const api = await openOwnerApi(baseURL!);
  let ownerContext: Awaited<ReturnType<typeof openOwnerBrowser>>['context'] | undefined;
  try {
    const channel = await api.createChannel('PUBLIC');
    const id = uniqueId();
    const text = `We keep the logs for a month ${id}`;
    const title = `Keep logs ${id}`;
    await api.send(channel.id, text);

    await member.goto(channel.path);
    await expect(messageRow(member, text)).toBeVisible();
    await chooseMessageAction(member, text, t('project.decisions.save.action'));
    const dialog = member.getByRole('dialog', { name: t('project.decisions.save.title') });
    // The window opens with the message's text.
    await expect(
      dialog.getByRole('textbox', { name: t('project.decisions.form.body') }),
    ).toHaveValue(text);
    await dialog
      .getByRole('textbox', { name: t('project.decisions.form.title'), exact: true })
      .fill(title);
    await dialog.getByRole('button', { name: t('project.decisions.save.submit') }).click();
    await member.getByRole('button', { name: t('project.decisions.save.openDecisions') }).click();
    // The first visit to this page in the run: `next dev` compiles it before the address changes.
    await expect(member).toHaveURL(new RegExp(`${DECISIONS_PATH}$`), { timeout: 30_000 });
    await expect(decisionCard(member, title)).toContainText(text);

    // The source leaves the first screen of the channel.
    for (let index = 0; index < LATER_MESSAGES; index += 1) {
      await api.send(channel.id, `Later message ${String(index)}`);
    }

    const other = await openOwnerBrowser(browser, testInfo);
    ownerContext = other.context;
    const owner = other.page;
    await owner.goto(DECISIONS_PATH);
    const card = decisionCard(owner, title);
    await expect(card).toContainText(text);
    await expect(card).toContainText(seedUsers.member.name);
    await card.getByRole('link', { name: t('project.decisions.source.open') }).click();

    await expect(owner).toHaveURL(new RegExp(`${channel.path}\\?message=[0-9a-f-]{36}$`));
    await expect(owner.getByRole('heading', { level: 1, name: channel.name })).toBeVisible();
    await expect(feed(owner).getByText(text, { exact: true })).toBeInViewport();
    // The feed stays on the source: its newest message is far below the screen.
    await expect(
      feed(owner).getByText(`Later message ${String(LATER_MESSAGES - 1)}`, { exact: true }),
    ).not.toBeInViewport();
  } finally {
    await ownerContext?.close();
    await api.dispose();
  }
});
