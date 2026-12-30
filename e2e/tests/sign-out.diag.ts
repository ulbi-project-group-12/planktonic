import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { submitPasswordLogin, userMenu } from '../support/login.js';
import { verificationLinkOf } from '../support/mailpit.js';
import { t } from '../support/messages.js';

// TEMPORARY (UL-743 diagnostics), revert before the final review. The WebKit sign-out with the
// service worker, observed without asking the page: it reports each step to the api (a 404 in
// its log, `/api/diag/<run>/<step>`) and to localStorage, and the session is checked from Node.

/** A string: the e2e project is typed for Node, without the DOM. */
const probe = (run: string) => `(() => {
  const note = (step) => {
    const line = Math.round(performance.timeOrigin + performance.now()) + ' ' + step;
    try {
      localStorage.setItem('diag', (localStorage.getItem('diag') || '') + line + '\\n');
    } catch {}
    new Image().src = '/api/diag/${run}/' + encodeURIComponent(step) + '?at=' + Date.now();
  };
  const wrap = (proto, name, label) => {
    const real = proto && proto[name];
    if (!real) return note(label + ' missing');
    proto[name] = function (...args) {
      const what = label + ' ' + (typeof args[0] === 'string' ? args[0] : '');
      note(what + ' called');
      const result = real.apply(this, args);
      Promise.resolve(result).then(
        (value) => note(what + ' resolved ' + (value && value.status ? value.status : !!value)),
        (error) => note(what + ' rejected ' + error),
      );
      return result;
    };
  };
  if ('serviceWorker' in navigator) {
    wrap(ServiceWorkerContainer.prototype, 'getRegistration', 'getRegistration');
    wrap(self.PushManager && PushManager.prototype, 'getSubscription', 'getSubscription');
    note('controlled ' + !!navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => note('controllerchange'));
  }
  wrap(self.LockManager && LockManager.prototype, 'request', 'lock');
  const realFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = String(input && input.url ? input.url : input);
    const result = realFetch.call(this, input, init);
    if (url.includes('/api/auth/')) {
      const what = 'fetch ' + new URL(url, location.href).pathname;
      note(what + ' called');
      result.then(
        (response) => note(what + ' answered ' + response.status),
        (error) => note(what + ' failed ' + error),
      );
    }
    return result;
  };
  for (const name of ['pagehide', 'pageshow', 'beforeunload', 'error', 'unhandledrejection']) {
    addEventListener(name, (event) => note(name + ' ' + location.pathname + ' ' + (event.reason || event.message || '')));
  }
  for (const name of ['pushState', 'replaceState']) {
    const real = history[name];
    history[name] = function (...args) {
      note(name + ' ' + args[2]);
      return real.apply(this, args);
    };
  }
  addEventListener('click', (event) => {
    if (!(event.target.textContent || '').includes('Sign out')) return;
    note('sign-out click');
    let ticks = 0;
    const timer = setInterval(() => {
      note('tick ' + ++ticks + ' ' + location.pathname);
      if (ticks === 10) clearInterval(timer);
    }, 700);
  }, true);
  note('document ' + location.pathname);
})();`;

const VARIANTS = {
  'with-worker': '',
  'no-push-call': 'if (self.PushManager) PushManager.prototype.getSubscription = async () => null;',
  'no-registration-call':
    'if (self.ServiceWorkerContainer) ServiceWorkerContainer.prototype.getRegistration = async () => undefined;',
  'no-web-locks': 'delete Navigator.prototype.locks;',
  blocked: '',
};

for (const [variant, stub] of Object.entries(VARIANTS)) {
  test.describe(variant, () => {
    test.use({ serviceWorkers: variant === 'blocked' ? 'block' : 'allow' });

    test(`sign-out: ${variant}`, async ({ page, context }) => {
      test.setTimeout(120_000);
      // Five accounts from one address: each run starts with fresh rate limits.
      execFileSync('node', ['scripts/clear-rate-limits.mjs']);
      // The stub goes first, so the probe reports the stubbed call.
      await context.addInitScript({ content: stub + '\n' + probe(variant) });

      const id = randomUUID().replaceAll('-', '').slice(0, 12);
      const user = {
        name: `E2E${id}`,
        email: `e2e-${id}@users.invalid`,
        password: `e2e-passphrase-${id}`,
      };
      await page.goto('/register');
      await page.getByLabel(t('auth.register.form.name'), { exact: true }).fill(user.name);
      await page.getByLabel(t('auth.fields.email'), { exact: true }).fill(user.email);
      await page.getByLabel(t('auth.fields.password'), { exact: true }).fill(user.password);
      await page
        .getByLabel(t('auth.register.form.confirmPassword'), { exact: true })
        .fill(user.password);
      await page
        .getByRole('checkbox', {
          name: `${t('auth.register.form.termsPrefix')} ${t('auth.register.form.termsLink')}`,
        })
        .click();
      await page.getByRole('button', { name: t('auth.register.form.submit') }).click();
      await expect(page).toHaveURL(/\/login/);
      await submitPasswordLogin(page, user);
      await expect(page).toHaveURL(/\/verify-email/);
      await page.goto(await verificationLinkOf(user.email));
      await page
        .getByRole('button', { name: t('auth.verifyEmail.link.submit'), exact: true })
        .click();
      await page.getByRole('button', { name: t('auth.verifyEmail.signIn'), exact: true }).click();
      await expect(page).toHaveURL(/\/login(?:\?|$)/);
      await submitPasswordLogin(page, user);
      await expect(page).toHaveURL(/\/workspaces\/create/);

      const cookie = async () =>
        (await context.cookies()).some((item) => item.name === 'refresh_token');
      console.log(`DIAG ${variant}: cookie before ${String(await cookie())}`);
      await userMenu(page, user.name).click();
      await page.getByRole('menuitem', { name: t('layout.header.userMenu.signOut') }).click();
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      await pause(9_000);

      const answers = await Promise.race([
        page.evaluate<string>('location.pathname'),
        pause(3_000).then(() => 'NO ANSWER'),
      ]);
      console.log(`DIAG ${variant}: page.url ${page.url()}; the page says ${answers}`);
      console.log(`DIAG ${variant}: cookie after ${String(await cookie())}`);
      const refresh = await context.request.post('/api/auth/refresh');
      console.log(`DIAG ${variant}: refresh from Node ${String(refresh.status())}`);
      const other = await context.newPage();
      await other.goto('/api/health/ready');
      console.log(
        `DIAG ${variant}: page log\n${await other.evaluate<string>("localStorage.getItem('diag') || ''")}`,
      );
    });
  });
}
