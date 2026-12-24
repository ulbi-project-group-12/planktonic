import { randomUUID } from 'node:crypto';
import { t } from '../support/messages.js';
import { seedWorkspace } from '../support/seed-users.js';
import { expect, test } from '../support/test.js';

// The hidden "N unread messages" text of a channel far down the sidebar's own scroll box stretched
// the page behind it, and a wheel took the whole app out of view (found with UL-851).

const CHANNEL_ID = '00000000-0000-7000-8000-000000000001';
const LAST = 'the last of many';

for (const width of [1024, 1280]) {
  test(`a long sidebar with unread channels scrolls inside itself and does not stretch the page at ${String(width)} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.route('**/api/workspaces/*/projects/*/channels', async (route) => {
      const response = await route.fetch();
      const channels = (await response.json()) as object[];
      const more = Array.from({ length: 60 }, (_, index) => ({
        ...channels[0],
        id: randomUUID(),
        name: index === 59 ? LAST : `many ${String(index + 1)}`,
        unreadCount: 3,
      }));
      await route.fulfill({ response, json: [...channels, ...more] });
    });
    await page.goto(`/workspaces/${seedWorkspace.slug}/channels/${CHANNEL_ID}`);
    const sidebar = page.getByRole('navigation', { name: t('layout.sidebar.nav') });
    const last = sidebar.getByRole('link', { name: LAST });
    await expect(last).toBeAttached();
    await expect(last).not.toBeInViewport();

    const stretched = await page.getByRole('main').evaluate((main: { parentElement: unknown }) => {
      interface Box {
        parentElement: Box | null;
        scrollHeight: number;
        clientHeight: number;
      }
      const found: number[] = [];
      // Every box around the page: none has anything to scroll to.
      for (let box = main.parentElement as Box | null; box; box = box.parentElement) {
        found.push(box.scrollHeight - box.clientHeight);
      }
      return Math.max(...found);
    });
    expect(stretched).toBe(0);

    await sidebar.hover();
    await page.mouse.wheel(0, 20_000);
    await expect(last).toBeInViewport({ ratio: 1 });
  });
}
