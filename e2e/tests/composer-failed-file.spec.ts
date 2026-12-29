import { t } from '../support/messages.js';
import { expect, test } from '../support/test.js';
import { createChannel, disposeUnreadChannels } from '../support/unread-channel.js';

/** UL-863: "Remove" came under the second tap of a double one on "Retry", and the file was lost. */

test.afterEach(disposeUnreadChannels);

const NAME = 'Screenshot_20261222-150937_com.android.chrome.beta_original.txt';

for (const viewport of [
  { width: 375, height: 553 },
  { width: 667, height: 331 },
]) {
  test.describe(`${String(viewport.width)}×${String(viewport.height)}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test('a double press on Retry keeps the file, and Send waits for it', async ({
      page,
      baseURL,
    }) => {
      const channel = await createChannel(baseURL!);
      let links = 0;
      await page.route('**/api/files/upload-url', async (route) => {
        links += 1;
        if (links === 1) await route.abort('failed');
        else await route.continue();
      });
      await page.goto(channel.path);
      const composer = page.getByRole('form', { name: t('chat.composer.form') });
      await composer
        .getByRole('combobox', { name: t('chat.composer.label'), exact: true })
        .fill('with a file');
      await composer
        .getByTestId('composer-file-input')
        .setInputFiles({ name: NAME, mimeType: 'text/plain', buffer: Buffer.from('text') });

      const retry = composer.getByRole('button', {
        name: t('chat.composer.retryUpload', { name: NAME }),
        exact: true,
      });
      await expect(retry).toBeVisible();
      await expect(
        composer.getByRole('button', { name: t('chat.composer.send'), exact: true }),
      ).toBeDisabled();

      // One place, two presses: no layout in jsdom, so only a browser can tell what is there.
      await retry.dblclick();
      await expect.poll(() => links).toBe(2);
      await expect(
        composer.getByRole('button', {
          name: t('chat.composer.removeFile', { name: NAME }),
          exact: true,
        }),
      ).toBeVisible();
    });
  });
}
