// The weekly walk for 30.11–06.12.2026 (beats-week-2026-12-06.mjs): the opening card, the login
// page with the GitHub button, a new channel, the Markdown toolbar, a send with its status, an
// edit, a delete, a failed send and its Retry, a direct conversation and a group one, then the
// two cards. Everything on screen goes through the real api of the stand.
//
// What this walk holds to, on top of walk.mjs's rules:
// - THE STAND IS SET UP THROUGH THE API before the recording: four fictional people register, the
//   owner makes a workspace and a project and invites the others by link, and they accept. The
//   one step the api has no way for is the email confirmation (the addresses are .invalid): it
//   is set in the database, as the development seed does for its own users.
// - THE PASSWORD NEVER LEAVES THIS PROCESS. It is random per run, typed into password fields
//   (shown as dots) and never logged or written to a file.
// - RUSSIAN. Every person's profile language is set to ru through the api, and both windows send
//   the language switcher's cookie, so every page is rendered in Russian.
// - EVERY CAPTION IS CHECKED, in the page and through the api.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { CHANNEL, PEOPLE, PROJECT, TEXT, WORKSPACE } from './beats-week-2026-12-06.mjs';

export const layout = 'solo';
/** Chrome in UTC, so no time on screen comes from this machine's time zone. */
export const chromeEnv = { TZ: 'UTC' };

const PASSWORD = `${randomBytes(15).toString('base64url')}aZ7`;

const js = (v) => JSON.stringify(v);
/** The first visible element for a selector (the sidebar exists twice: desktop and the drawer). */
const visible = (selector) =>
  `[...document.querySelectorAll(${js(selector)})].find((el) => el.getBoundingClientRect().width)`;
/** The n-th visible button or link with exactly this text. */
const button = (text, nth = 0) =>
  `[...document.querySelectorAll('button, a')].filter((el) => el.innerText.trim() === ${js(text)} && el.getBoundingClientRect().width)[${nth}]`;
const field = (label) =>
  `[...document.querySelectorAll('label')].find((l) => l.innerText.trim().replace(/\\*$/, '') === ${js(label)})?.control`;
const LOGIN_EMAIL = `document.querySelector('input[type="email"], input[autocomplete="email"], input[autocomplete="username"]')`;
const LOGIN_PASSWORD = `document.querySelector('input[autocomplete="current-password"]')`;
const GITHUB = `[...document.querySelectorAll('a')].find((el) => el.innerText.includes('Войти через GitHub'))`;
const COMPOSER = `document.querySelector('form[aria-label="Отправить сообщение"] textarea')`;
const SEND = `document.querySelector('form[aria-label="Отправить сообщение"] button[type="submit"]')`;
const toolbarButton = (label) =>
  `document.querySelector('[role="toolbar"][aria-label="Форматирование"] button[aria-label=${js(label)}]')`;
const ROWS = `[...document.querySelectorAll('article[data-message-id]')]`;
const rowWith = (text) => `${ROWS}.find((el) => el.innerText.includes(${js(text)}))`;
const actionsOf = (text) =>
  `(${rowWith(text)})?.querySelector('button[aria-label="Действия сообщения"]')`;
const menuItem = (text) =>
  `[...document.querySelectorAll('[role="menuitem"]')].find((el) => el.innerText.includes(${js(text)}))`;
const dialogButton = (text) =>
  `[...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find((el) => el.innerText.trim() === ${js(text)})`;
const EDITOR = `document.querySelector('textarea[aria-label="Редактировать сообщение"]')`;
const OPEN_MENU = `document.querySelector('button[aria-label="Открыть меню"]')`;
const NEW_GROUP = visible('button[aria-label="Новая групповая переписка"]');
const checkbox = (name) =>
  `[...document.querySelectorAll('[role="dialog"] label')].find((l) => l.innerText.trim() === ${js(name)})`;
const atPath = (path) => `location.pathname === ${js(path)}`;
const has = (selector) => `!!(${selector})`;
const wsPath = `/workspaces/${WORKSPACE.slug}`;
const WORKSPACE_CARD = `[...document.querySelectorAll('a')].find((el) => el.getAttribute('href') === ${js(wsPath)} && el.innerText.includes(${js(WORKSPACE.name)}) && el.getBoundingClientRect().width)`;

/* ── the stand, through the api ───────────────────────────────────────────────────────────── */
async function call(base, method, path, { token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : undefined;
}

const tokens = new Map();
async function token(base, person) {
  if (!tokens.has(person.email)) {
    const { accessToken } = await call(base, 'POST', '/api/auth/login', {
      body: { email: person.email, password: PASSWORD },
    });
    tokens.set(person.email, accessToken);
  }
  return tokens.get(person.email);
}
const api = async (w, person, method, path, body) =>
  call(w.base, method, path, { token: await token(w.base, person), body });

/** The addresses are .invalid: the confirmation is set in the database, as the seed does. */
function confirmEmails(emails) {
  const project = process.env.DEMO_PROJECT ?? 'demo-walk';
  const list = emails.map((e) => `'${e.replace(/'/g, "''")}'`).join(', ');
  const r = spawnSync(
    'docker',
    [
      'exec',
      `${project}-postgres-1`,
      'psql',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      process.env.POSTGRES_USER ?? 'app',
      '-d',
      process.env.POSTGRES_DB ?? 'app',
      '-tAc',
      `UPDATE users SET email_verified_at = now() WHERE email IN (${list}) RETURNING email`,
    ],
    { encoding: 'utf8' },
  );
  const confirmed = r.stdout.split('\n').filter((l) => l.includes('@'));
  if (r.status !== 0 || confirmed.length !== emails.length)
    throw new Error(`confirming the addresses: ${r.stderr || r.stdout}`);
}

async function signIn(w, win, person) {
  await w.click(win, LOGIN_EMAIL, 150);
  await w.type(win, person.email, 30);
  await w.click(win, LOGIN_PASSWORD, 150);
  await w.type(win, PASSWORD, 12);
  await w.click(win, button('Войти'), 300);
}

export async function prepare({ a, b, base, log }) {
  const people = Object.values(PEOPLE);
  for (const p of people) {
    const r = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: p.name,
        email: p.email,
        password: PASSWORD,
        confirmPassword: PASSWORD,
      }),
    });
    if (r.status === 409) throw new Error(`${p.email} already exists: run stand.sh reset first`);
    if (!r.ok)
      throw new Error(`register ${p.email}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
  confirmEmails(people.map((p) => p.email));
  const w = { base };
  for (const p of people) await api(w, p, 'PATCH', '/api/users/me', { locale: 'ru' });
  await api(w, PEOPLE.owner, 'POST', '/api/workspaces', WORKSPACE);
  for (const p of people.slice(1)) {
    const invite = await api(w, PEOPLE.owner, 'POST', `/api/workspaces/${WORKSPACE.slug}/invites`, {
      role: 'MEMBER',
    });
    await api(w, p, 'POST', `/api/invites/${encodeURIComponent(invite.token)}/accept`);
  }
  await api(w, PEOPLE.owner, 'POST', `/api/workspaces/${WORKSPACE.slug}/projects`, PROJECT);
  const members = await api(w, PEOPLE.owner, 'GET', `/api/workspaces/${WORKSPACE.slug}/members`);
  if (members.length !== 4) throw new Error(`the workspace has ${members.length} members, not 4`);
  log(`stand: 4 people, workspace ${WORKSPACE.slug}, project ${PROJECT.key}`);

  // Russian in both windows from the first byte (the switcher's cookie), Chrome itself in UTC.
  for (const win of [a, b])
    await win.send('Network.setCookie', { name: 'locale', value: 'ru', url: base });
  const zone = await a.eval('Intl.DateTimeFormat().resolvedOptions().timeZone');
  if (zone !== 'UTC') throw new Error(`Chrome runs in ${zone}, not UTC`);

  // Глеб signs in before the recording; his window is shown only from the direct conversation on.
  await b.goto('/login');
  await b.waitFor(has(LOGIN_PASSWORD), 'the login form in B');
  const fakeWalk = { click: async (win, sel) => clickNow(win, sel), type: typeNow };
  await signIn(fakeWalk, b, PEOPLE.guest);
  await b.waitFor(`location.pathname.startsWith('/workspaces')`, 'B signed in');
  await b.goto(wsPath);

  // Вера's window opens on the login page: the video starts on the opening card, then shows it.
  await a.goto('/login');
  await a.waitFor(`${has(LOGIN_PASSWORD)} && ${has(GITHUB)}`, 'the login page');
  return { people: people.length };
}

/** Clicks before the recording: no pointer, no still. */
async function clickNow(win, selector) {
  const box = await win.waitFor(
    `(() => { const r = (${selector})?.getBoundingClientRect(); return r && r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`,
    selector,
  );
  for (const type of ['mousePressed', 'mouseReleased'])
    await win.send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    });
  await new Promise((r) => setTimeout(r, 200));
}
async function typeNow(win, text) {
  await win.send('Input.insertText', { text });
  await new Promise((r) => setTimeout(r, 200));
}

/* ── the walk's helpers ────────────────────────────────────────────────────────────────────── */
/** Messages of a channel through the api, oldest first. */
async function messagesOf(w, person, channelId) {
  const page = await api(w, person, 'GET', `/api/channels/${channelId}/messages?limit=50`);
  const items = Array.isArray(page) ? page : (page.items ?? page.messages ?? []);
  return [...items].sort((x, y) => Number(x.seq) - Number(y.seq));
}

/** Moves the real mouse over an element, so :hover styles (the row's "…" button) apply. */
async function hover(win, selector) {
  const box = await win.waitFor(
    `(() => { const r = (${selector})?.getBoundingClientRect(); return r && r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`,
    'an element to hover',
  );
  await win.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
}

const channelIdOf = (win) =>
  win.eval(`location.pathname.match(/\\/channels\\/([0-9a-f-]{36})$/)?.[1] ?? null`);

/**
 * Holds every message POST of one window for `ms` before letting it go to the server as it was.
 * `stop()` lets the rest through at once.
 */
async function holdSends(w, win, ms) {
  const off = w.cdp.on('Fetch.requestPaused', ({ requestId, request }, sid) => {
    if (sid !== win.sessionId) return;
    const go = () => win.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
    if (request.method === 'POST') setTimeout(go, ms);
    else void go();
  });
  await win.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/channels/*/messages' }] });
  return {
    async stop() {
      await win.send('Fetch.disable');
      off();
    },
  };
}

/** Types into the composer and sends with the button. */
async function compose(w, win, text) {
  await w.click(win, COMPOSER, 150);
  await w.type(win, text, 28);
  await w.click(win, SEND, 300);
}

export async function scenario(w) {
  const { a, b, sleep, log } = w;
  const { owner, guest, nina, oleg } = PEOPLE;

  /* ── the opening card ────────────────────────────────────────────────────────────────────── */
  await w.showCard('opening');
  await w.beat('opening');
  await w.hold();
  await w.setLayout('solo');

  /* ── the login page: the GitHub button is shown, not clicked ─────────────────────────────── */
  await w.beat('login', { still: false });
  await w.pointAt(a, GITHUB);
  await w.still('open');
  const href = await a.eval(`(${GITHUB}).getAttribute('href')`);
  if (!/github/i.test(href)) throw new Error(`the GitHub button goes to ${href}`);
  await w.hold();
  await signIn(w, a, owner);
  await a.waitFor(`location.pathname.startsWith('/workspaces')`, 'signed in');
  await sleep(1500);
  // With a workspace the login lands on the list of workspaces.
  if (!(await a.eval(atPath(wsPath)))) await w.click(a, WORKSPACE_CARD, 300);
  await a.waitFor(atPath(wsPath), 'the workspace page');
  const createChannel = visible(`a[aria-label="Создать канал в ${PROJECT.name}"]`);
  await a.waitFor(has(createChannel), 'the project in the sidebar');
  await a.waitFor(has(NEW_GROUP), 'the direct messages section');
  await sleep(500);

  /* ── the sidebar, a new open channel ─────────────────────────────────────────────────────── */
  await w.beat('sidebar');
  await w.hold();
  await w.click(a, createChannel, 300);
  await a.waitFor(has(field('Название')), 'the channel form');
  await w.beat('channel-create');
  await w.click(a, field('Название'), 150);
  await w.type(a, CHANNEL.name, 60);
  await w.click(a, field('Описание'), 150);
  await w.type(a, CHANNEL.description, 35);
  await w.hold();
  await w.click(a, button('Создать канал'), 300);
  await a.waitFor(`/\\/channels\\/[0-9a-f-]{36}$/.test(location.pathname)`, 'the channel page');
  const channelId = await channelIdOf(a);
  await a.waitFor(has(COMPOSER), 'the composer');
  const sidebarChannel = visible(`a[href$="/channels/${channelId}"]`);
  await a.waitFor(
    `(${sidebarChannel})?.innerText.includes(${js(CHANNEL.name)})`,
    'the channel in the sidebar',
  );
  const channels = await api(
    w,
    owner,
    'GET',
    `/api/workspaces/${WORKSPACE.slug}/projects/${PROJECT.key}/channels`,
  );
  if (!channels.some((c) => c.id === channelId && c.name === CHANNEL.name && c.type === 'PUBLIC'))
    throw new Error(`the api lists ${js(channels.map((c) => [c.name, c.type]))}`);
  await w.beat('channel-page');
  await w.hold();

  /* ── the composer: bold, a list, a code span ─────────────────────────────────────────────── */
  await w.beat('composer');
  await w.click(a, COMPOSER, 150);
  await w.type(a, `${TEXT.intro}${TEXT.bold}`, 45);
  await a.eval(
    `(() => { const t = ${COMPOSER}; t.setSelectionRange(${TEXT.intro.length}, ${TEXT.intro.length + TEXT.bold.length}); })()`,
  );
  await sleep(500);
  await w.click(a, toolbarButton('Жирный'), 500);
  await a.eval(
    `(() => { const t = ${COMPOSER}; t.setSelectionRange(t.value.length, t.value.length); })()`,
  );
  await w.type(a, '\n', 30);
  await w.click(a, toolbarButton('Список'), 300);
  await w.type(a, `${TEXT.item1}\n`, 45);
  await w.click(a, toolbarButton('Список'), 300);
  await w.type(a, `${TEXT.item2}${TEXT.code}`, 45);
  await a.eval(
    `(() => { const t = ${COMPOSER}; t.setSelectionRange(t.value.length - ${TEXT.code.length}, t.value.length); })()`,
  );
  await sleep(400);
  await w.click(a, toolbarButton('Код'), 500);
  const body = `${TEXT.intro}**${TEXT.bold}**\n- ${TEXT.item1}\n- ${TEXT.item2}\`${TEXT.code}\``;
  const drafted = await a.eval(`(${COMPOSER}).value`);
  if (drafted !== body) throw new Error(`the composer has ${js(drafted)}, not ${js(body)}`);
  await w.hold();

  /* ── the send: optimistic row with "Отправляем…", then confirmed ─────────────────────────── */
  // This page's message POSTs are held 2.5 s before they go out (the real request, unchanged), so
  // the pending state can be read.
  const slow = await holdSends(w, a, 2500);
  await w.click(a, SEND, 100);
  await a.waitFor(`(${rowWith(TEXT.item1)})?.innerText.includes('Отправляем…')`, 'the pending row');
  await w.beat('sending');
  await w.hold();
  await a.waitFor(
    `(() => { const r = ${rowWith(TEXT.item1)}; return r && !r.innerText.includes('Отправляем…') && r.querySelector('strong')?.innerText === ${js(TEXT.bold)} && r.querySelectorAll('li').length === 2 && r.querySelector('code')?.innerText === ${js(TEXT.code)}; })()`,
    'the confirmed, rendered row',
    15_000,
  );
  await slow.stop();
  let stored = await messagesOf(w, owner, channelId);
  if (stored.length !== 1 || stored[0].body !== body)
    throw new Error(`the api has ${js(stored.map((m) => m.body))}`);
  log('send: one message stored, rendered with strong, 2 li, code');
  await w.beat('sent');
  await w.hold();

  /* ── edit: the "…" menu, the editor, "изменено" ──────────────────────────────────────────── */
  await hover(a, rowWith(TEXT.item1));
  await sleep(300);
  await w.click(a, actionsOf(TEXT.item1), 400);
  await a.waitFor(has(menuItem('Редактировать')), 'the actions menu');
  await w.beat('edit');
  await w.hold();
  await w.click(a, menuItem('Редактировать'), 400);
  await a.waitFor(has(EDITOR), 'the editor');
  const at = TEXT.intro.length + TEXT.bold.length + 4;
  await w.click(a, EDITOR, 150);
  await a.eval(`(${EDITOR}).setSelectionRange(${at}, ${at})`);
  // One insert: the editor moves the caret to the end after its first re-render.
  await a.send('Input.insertText', { text: ' в пятницу' });
  await sleep(300);
  await w.click(a, button('Сохранить'), 300);
  const editedBody = body.replace(`**${TEXT.bold}**`, `**${TEXT.bold}** в пятницу`);
  await a.waitFor(
    `!(${EDITOR}) && (${rowWith('в пятницу')})?.innerText.includes('изменено')`,
    'the edited row',
  );
  stored = await messagesOf(w, owner, channelId);
  if (stored.length !== 1 || stored[0].body !== editedBody || !stored[0].editedAt)
    throw new Error(`after the edit the api has ${js(stored.map((m) => [m.body, m.editedAt]))}`);
  log('edit: body and editedAt stored');
  await hover(a, COMPOSER);
  await w.beat('edited');
  await w.hold();

  /* ── delete: a second message, the dialog, the tombstone ─────────────────────────────────── */
  await compose(w, a, TEXT.doomed);
  await a.waitFor(
    `(() => { const r = ${rowWith(TEXT.doomed)}; return r && !r.innerText.includes('Отправляем…'); })()`,
    'the second message',
  );
  await sleep(800);
  await hover(a, rowWith(TEXT.doomed));
  await sleep(300);
  await w.click(a, actionsOf(TEXT.doomed), 400);
  await w.click(a, menuItem('Удалить'), 400);
  await a.waitFor(has(dialogButton('Удалить')), 'the delete dialog');
  await w.beat('delete');
  await w.hold();
  const doomedId = await a.eval(`(${rowWith(TEXT.doomed)}).dataset.messageId`);
  await w.click(a, dialogButton('Удалить'), 300);
  await a.waitFor(
    `(() => { const r = document.querySelector('article[data-message-id=${js(doomedId)}]'); return r && r.innerText.includes('Сообщение удалено') && !r.innerText.includes(${js(TEXT.doomed)}); })()`,
    'the tombstone',
  );
  stored = await messagesOf(w, owner, channelId);
  const gone = stored.find((m) => m.id === doomedId);
  if (!gone?.deletedAt || gone.body) throw new Error(`the deleted message in the api: ${js(gone)}`);
  log('delete: deletedAt set, no body in the api');
  await hover(a, COMPOSER);
  await w.beat('deleted');
  await w.hold();

  /* ── a failed send and Retry ─────────────────────────────────────────────────────────────── */
  await a.network({ offline: true });
  await sleep(600);
  await compose(w, a, TEXT.offline);
  await a.waitFor(
    `(${rowWith(TEXT.offline)})?.innerText.includes('Не отправлено: нет подключения к интернету')`,
    'the failed row',
  );
  await a.waitFor(`!!(${rowWith(TEXT.offline)})?.querySelector('button')`, 'Retry');
  await w.beat('failed');
  await w.hold();
  await a.network({ offline: false });
  await a.waitFor('navigator.onLine', 'the page back online');
  await sleep(1200);
  const retry = `[...(${rowWith(TEXT.offline)}).querySelectorAll('button')].find((el) => el.innerText.trim() === 'Повторить')`;
  await w.click(a, retry, 300);
  await a.waitFor(
    `(() => { const rs = ${ROWS}.filter((el) => el.innerText.includes(${js(TEXT.offline)})); return rs.length === 1 && !rs[0].innerText.includes('Не отправлено') && !rs[0].innerText.includes('Отправляем…'); })()`,
    'the retried message',
  );
  stored = await messagesOf(w, owner, channelId);
  const retried = stored.filter((m) => m.body === TEXT.offline);
  if (retried.length !== 1)
    throw new Error(`the api has ${retried.length} copies of the retried message`);
  log('retry: one copy stored');
  await w.beat('retry');
  await w.hold();

  /* ── a direct conversation: "Написать" on the members page ───────────────────────────────── */
  await w.click(a, visible('a[href="/workspaces"]'), 300);
  await a.waitFor(has(WORKSPACE_CARD), 'the list of workspaces');
  await w.click(a, WORKSPACE_CARD, 300);
  await a.waitFor(atPath(wsPath), 'the workspace page');
  await w.click(a, button('Активные приглашения'), 300);
  await a.waitFor(atPath(`${wsPath}/members`), 'the members page');
  const writeTo = `document.querySelector('button[aria-label=${js(`Написать: ${guest.name}`)}]')`;
  await a.waitFor(has(writeTo), 'the members table');
  await sleep(400);
  await w.beat('dm');
  await w.hold();
  await w.click(a, writeTo, 300);
  await a.waitFor(
    `/\\/channels\\/[0-9a-f-]{36}$/.test(location.pathname) && ${has(COMPOSER)}`,
    'the direct conversation',
  );
  const dmId = await channelIdOf(a);
  await a.waitFor(
    `(${visible(`a[href$="/channels/${dmId}"]`)})?.innerText.includes(${js(guest.name)})`,
    'the conversation in the sidebar',
  );
  await compose(w, a, TEXT.dm);
  await a.waitFor(
    `(() => { const r = ${rowWith(TEXT.dm)}; return r && !r.innerText.includes('Отправляем…'); })()`,
    'the sent DM',
  );
  const dms = await api(w, guest, 'GET', `/api/workspaces/${WORKSPACE.slug}/direct-messages`);
  if (!dms.some((d) => d.channelId === dmId && d.peer?.name === owner.name))
    throw new Error(`Глеб's direct messages: ${js(dms)}`);
  await w.beat('dm-sent');
  await w.hold();

  /* ── Глеб: opens it from his sidebar and answers; Вера gets the answer live ──────────────── */
  await w.setLayout('pair');
  await b.goto(wsPath);
  await b.waitFor(has(OPEN_MENU), 'B: the menu button');
  await sleep(600);
  await w.click(b, OPEN_MENU, 500);
  const dmInB = visible(`a[href$="/channels/${dmId}"]`);
  await b.waitFor(
    `(${dmInB})?.innerText.includes(${js(owner.name)})`,
    'B: the conversation in the drawer',
  );
  await w.click(b, dmInB, 300);
  await b.waitFor(
    `${atPath(`${wsPath}/channels/${dmId}`)} && ${has(rowWith(TEXT.dm))}`,
    'B: the conversation',
  );
  await sleep(600);
  await w.beat('dm-live');
  await w.hold();
  await compose(w, b, TEXT.dmReply);
  await a.waitFor(has(rowWith(TEXT.dmReply)), 'A: the answer, live');
  if (!(await a.eval(atPath(`${wsPath}/channels/${dmId}`))))
    throw new Error('A left the conversation');
  log('dm: the answer reached A without a reload');
  await w.beat('dm-reply');
  await w.hold();

  /* ── a group conversation of four ────────────────────────────────────────────────────────── */
  await w.setLayout('solo');
  await a.waitFor(has(NEW_GROUP), 'the "+" of direct messages');
  await w.click(a, NEW_GROUP, 400);
  for (const p of [guest, nina, oleg]) {
    await a.waitFor(has(checkbox(p.name)), `${p.name} in the list`);
    await w.click(a, checkbox(p.name), 250);
  }
  await w.beat('group');
  await w.hold();
  await w.click(a, dialogButton('Создать переписку'), 300);
  await a.waitFor(
    `/\\/channels\\/[0-9a-f-]{36}$/.test(location.pathname) && ${has(COMPOSER)} && location.pathname !== ${js(`${wsPath}/channels/${dmId}`)}`,
    'the group',
  );
  const groupId = await channelIdOf(a);
  const groups = await api(
    w,
    owner,
    'GET',
    `/api/workspaces/${WORKSPACE.slug}/group-conversations`,
  );
  const group = groups.find((g) => g.channelId === groupId);
  const names = (group?.participants ?? []).map((p) => p.name).sort();
  if (
    js(names) !== js([guest.name, nina.name, oleg.name].sort()) &&
    js(names) !== js([owner.name, guest.name, nina.name, oleg.name].sort())
  )
    throw new Error(`the group's participants: ${js(group)}`);
  await compose(w, a, TEXT.group);
  await a.waitFor(
    `(() => { const r = ${rowWith(TEXT.group)}; return r && !r.innerText.includes('Отправляем…'); })()`,
    'the group message',
  );
  await w.beat('group-page');
  await w.hold();

  /* ── Глеб has the group too ──────────────────────────────────────────────────────────────── */
  await w.setLayout('pair');
  await b.goto(wsPath);
  await b.waitFor(has(OPEN_MENU), 'B: the menu button');
  await sleep(500);
  await w.click(b, OPEN_MENU, 500);
  const groupInB = visible(`a[href$="/channels/${groupId}"]`);
  await b.waitFor(has(groupInB), 'B: the group in the drawer');
  await w.click(b, groupInB, 300);
  await b.waitFor(
    `${atPath(`${wsPath}/channels/${groupId}`)} && ${has(rowWith(TEXT.group))}`,
    'B: the group',
  );
  const groupsOfB = await api(
    w,
    guest,
    'GET',
    `/api/workspaces/${WORKSPACE.slug}/group-conversations`,
  );
  if (!groupsOfB.some((g) => g.channelId === groupId))
    throw new Error("the group is not in Глеб's list");
  await sleep(500);
  await w.beat('group-live');
  await w.hold();

  /* ── what has no screen ──────────────────────────────────────────────────────────────────── */
  await w.showCard('infra');
  await w.beat('infra');
  await w.hold();
}
