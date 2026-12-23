import type { Page } from '@playwright/test';
import {
  chooseMessageAction,
  messageRow,
  openOwnerApi,
  openOwnerBrowser,
  sendMessage,
  uniqueId,
} from '../support/channel-scenario.js';
import { t } from '../support/messages.js';
import { expect, test } from '../support/test.js';

/**
 * UL-735: a reaction of one member appears at another without a reload, and a removed one
 * disappears at both. The member (saved session) and the owner (a browser of their own) have the
 * same channel open. The feed's own recovery read runs once a minute, far beyond the assertion
 * timeout, so only the live events can satisfy the checks on the other person's page.
 */

const EMOJI = '🎉';

/** The chip's accessible name; `translator` does not expand the catalog's ICU plural. */
function chipName(key: 'chip' | 'chipMine', count: number): string {
  return t(`chat.reactions.${key}`, { emoji: EMOJI }).replace(
    /\{count, plural, one \{([^}]*)\} other \{([^}]*)\}\}/,
    (_match, one: string, other: string) => (count === 1 ? one : other).replace('#', String(count)),
  );
}

function reactions(page: Page, text: string) {
  return messageRow(page, text).getByRole('group', { name: t('chat.reactions.label') });
}

/** The chip as its reader sees it: the count, and whether their own reaction is in it. */
async function expectChip(page: Page, text: string, count: number, mine: boolean): Promise<void> {
  const chip = reactions(page, text).getByRole('button', {
    name: chipName(mine ? 'chipMine' : 'chip', count),
    exact: true,
  });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('aria-pressed', String(mine));
}

test('a reaction and its removal reach the other member without a reload', async ({
  page: member,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const api = await openOwnerApi(baseURL!);
  let ownerContext: Awaited<ReturnType<typeof openOwnerBrowser>>['context'] | undefined;
  try {
    const channel = await api.createChannel('PUBLIC');
    const text = `React to this ${uniqueId()}`;
    await api.send(channel.id, text);

    const other = await openOwnerBrowser(browser, testInfo);
    ownerContext = other.context;
    const owner = other.page;
    await member.goto(channel.path);
    await owner.goto(channel.path);
    await expect(messageRow(member, text)).toBeVisible();
    await expect(messageRow(owner, text)).toBeVisible();

    // A message that arrives live in each direction: both sockets are connected before anyone
    // reacts.
    const ping = `ping ${uniqueId()}`;
    await sendMessage(owner, ping);
    await expect(messageRow(member, ping)).toBeVisible();
    const pong = `pong ${uniqueId()}`;
    await sendMessage(member, pong);
    await expect(messageRow(owner, pong)).toBeVisible();

    await chooseMessageAction(member, text, t('chat.feed.reactAction'));
    await member
      .getByRole('dialog', { name: t('chat.reactions.pickerTitle') })
      .getByRole('button', { name: t('chat.reactions.pick', { emoji: EMOJI }), exact: true })
      .click();
    await expectChip(member, text, 1, true);
    await expectChip(owner, text, 1, false);

    await reactions(owner, text)
      .getByRole('button', { name: chipName('chip', 1), exact: true })
      .click();
    await expectChip(owner, text, 2, true);
    await expectChip(member, text, 2, true);

    await reactions(member, text)
      .getByRole('button', { name: chipName('chipMine', 2), exact: true })
      .click();
    await expectChip(member, text, 1, false);
    await expectChip(owner, text, 1, true);

    // The last one is taken back: the chips are gone for both.
    await reactions(owner, text)
      .getByRole('button', { name: chipName('chipMine', 1), exact: true })
      .click();
    // The row is checked first: a missing row or page would have no chips either.
    for (const page of [owner, member]) {
      await expect(messageRow(page, text)).toBeVisible();
      await expect(reactions(page, text)).toHaveCount(0);
    }
  } finally {
    await ownerContext?.close();
    await api.dispose();
  }
});
