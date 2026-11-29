// The onboarding walk: a visitor registers from the landing page, signs in, creates a workspace and
// invites a guest by link; the guest registers, comes back to the invite and joins; the used link
// then says so; the owner creates projects, is refused a taken key and picks another, reloads the
// page and stays signed in, and renames themself in the profile. Everything goes through the real api of the
// stand. walk.mjs records it: `pnpm demo:walk --walk onboarding`.
//
// What this walk holds to, on top of walk.mjs's rules:
// - A RELOAD IS PART OF THE STORY. The access token lives in the page's memory; a full load gets a
//   new one with one `POST /api/auth/refresh` (the refresh cookie). The walk reloads the owner's
//   window once and opens the used invite link in the guest's, and checks both stay signed in.
// - THE PASSWORD NEVER LEAVES THIS PROCESS. It is random per run, typed into password fields
//   (shown as dots) and never logged or written to a file.
// - EVERY CAPTION IS CHECKED, in the page and, where the page cannot show it, through the api.
import { randomBytes } from 'node:crypto';
import { PEOPLE, PROJECTS, TIME_ZONE, WORKSPACE } from './beats-onboarding.mjs';

export const layout = 'solo';
/** Chrome in UTC, so the profile's default time zone is not this machine's. */
export const chromeEnv = { TZ: 'UTC' };

/** In the api's built-in list of breached passwords, so the answer needs no outside service. */
const BREACHED_PASSWORD = 'correcthorsebatterystaple';
const PASSWORD = `${randomBytes(15).toString('base64url')}aZ7`;

const js = (v) => JSON.stringify(v);
/** The n-th visible button or link with exactly this text. */
const button = (text, nth = 0) =>
  `[...document.querySelectorAll('button, a')].filter((el) => el.innerText.trim() === ${js(text)} && el.getBoundingClientRect().width)[${nth}]`;
const field = (label) =>
  `[...document.querySelectorAll('label')].find((l) => l.innerText.trim().replace(/\\*$/, '') === ${js(label)})?.control`;
const TERMS = `document.querySelector('button[role="checkbox"]')`;
const LOGIN_PASSWORD = `document.querySelector('input[autocomplete="current-password"]')`;
const INVITE_LINK = `document.querySelector('input[aria-label="Invite-ссылка"]')`;
const USER_MENU = `document.querySelector('button[aria-label^="Меню пользователя"]')`;
const menuItem = (text) =>
  `[...document.querySelectorAll('[role="menuitem"]')].find((el) => el.innerText.includes(${js(text)}))`;
const TZ_SELECT = `document.querySelector('button[aria-label="Часовой пояс"]')`;
const TZ_SEARCH = `document.querySelector('[data-slot="select-search"] input')`;
const tzOption = (value) => `document.querySelector('[role="option"][data-value=${js(value)}]')`;
/** The first match that is on screen (the sidebar exists twice: the desktop one and the drawer). */
const visible = (selector) =>
  `[...document.querySelectorAll(${js(selector)})].find((el) => el.getBoundingClientRect().width)`;
const NEW_PROJECT = visible('a[aria-label="Создать проект"]');
const PROJECT_LINKS = `[...document.querySelectorAll('nav[aria-label="Проекты"] a')].filter((el) => el.getBoundingClientRect().width)`;
const projectLink = (name) => `${PROJECT_LINKS}.find((el) => el.innerText.trim() === ${js(name)})`;
/** What the sidebar lists, and which of them is highlighted. */
const SIDEBAR_PROJECTS = `({ names: ${PROJECT_LINKS}.map((el) => el.innerText.trim()), active: ${PROJECT_LINKS}.filter((el) => el.getAttribute('aria-current') === 'page').map((el) => el.innerText.trim()) })`;
const PROJECTS_SECTION = `${visible('section[aria-label="Проекты пространства"]')}?.innerText ?? ''`;
const HEADING = `document.querySelector('main h1')?.innerText.trim()`;
const atPath = (path) => `location.pathname === ${js(path)}`;
/** A DOM node cannot be returned to this process: wait for its presence instead. */
const has = (selector) => `!!(${selector})`;
const shows = (text) => `document.body.innerText.includes(${js(text)})`;

export async function prepare({ cdp, a, base }) {
  // "Копировать" writes to the clipboard; headless Chrome asks nobody, so the walk allows it.
  await cdp.send('Browser.grantPermissions', {
    browserContextId: a.contextId,
    origin: base,
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  });
  const zone = await a.eval('Intl.DateTimeFormat().resolvedOptions().timeZone');
  if (zone !== 'UTC') throw new Error(`Chrome runs in ${zone}, not UTC`);
  // The landing page is loaded before the recording starts, so the video opens on it.
  await a.goto('/');
  return {};
}

const projectsPath = `/api/workspaces/${WORKSPACE.slug}/projects`;
const projectPath = (key) => `/workspaces/${WORKSPACE.slug}/projects/${key}`;

/** One sign-in per person for the walk's own api requests; the token stays in this process. */
const tokens = new Map();
async function token(base, person) {
  if (!tokens.has(person.email)) {
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: person.email, password: PASSWORD }),
    });
    if (!login.ok) throw new Error(`api login as ${person.email}: ${login.status}`);
    tokens.set(person.email, (await login.json()).accessToken);
  }
  return tokens.get(person.email);
}

/** A request to the stand's api from this process, as one of the walk's users: the status. */
async function apiStatus(base, person, method, path) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${await token(base, person)}` },
  });
  await response.arrayBuffer();
  return response.status;
}

/** A GET to the stand's api as one of the walk's users: the body. */
async function api(base, person, path) {
  const response = await fetch(`${base}${path}`, {
    headers: { authorization: `Bearer ${await token(base, person)}` },
  });
  if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
  return response.json();
}

/**
 * Watches one window: the requests `method path` it sends (with their answers) and every address
 * it shows. `settled()` waits until each request seen has its answer and keeps watching, so a
 * request sent later (a second refresh after a 401, say) is still counted; `stop()` ends the watch
 * and returns the answers of everything seen.
 */
function watch(w, win, method, path) {
  const requests = new Map();
  const visited = [];
  const mine = (fn) => (params, sessionId) => {
    if (sessionId === win.sessionId) fn(params);
  };
  const offs = [
    w.cdp.on(
      'Network.requestWillBeSent',
      mine(({ requestId, request }) => {
        if (request.method === method && new URL(request.url).pathname === path)
          requests.set(requestId, null);
      }),
    ),
    w.cdp.on(
      'Network.responseReceived',
      mine(({ requestId, response }) => {
        if (requests.has(requestId)) requests.set(requestId, response.status);
      }),
    ),
    w.cdp.on(
      'Page.frameNavigated',
      mine(({ frame }) => {
        if (!frame.parentId) visited.push(new URL(frame.url).pathname);
      }),
    ),
    w.cdp.on(
      'Page.navigatedWithinDocument',
      mine(({ url }) => visited.push(new URL(url).pathname)),
    ),
  ];
  return {
    visited,
    async settled() {
      for (let i = 0; i < 50 && [...requests.values()].includes(null); i++) await w.sleep(100);
      return [...requests.values()];
    },
    stop() {
      for (const off of offs) off();
      return [...requests.values()];
    },
  };
}

/** The projects as the api lists them for the owner, as `KEY name`. */
async function projectsByApi(w) {
  const list = await api(w.base, PEOPLE.owner, projectsPath);
  return list.map((p) => `${p.key} ${p.name}`);
}

/** Stops unless the sidebar lists exactly what the api lists, in that order, with `active` lit. */
async function checkSidebar(w, expected, active) {
  const byApi = await projectsByApi(w);
  if (js([...byApi].sort()) !== js([...expected].sort()))
    throw new Error(`the api lists ${js(byApi)}, not ${js(expected)}`);
  const want = { names: byApi.map((p) => p.slice(p.indexOf(' ') + 1)), active: [active] };
  await w.a
    .waitFor(`JSON.stringify(${SIDEBAR_PROJECTS}) === ${js(js(want))}`, 'the sidebar')
    .catch(async () => {
      throw new Error(`the sidebar shows ${js(await w.a.eval(SIDEBAR_PROJECTS))}, not ${js(want)}`);
    });
  w.log(`projects: api and sidebar ${js(byApi)}, highlighted ${active}`);
}

/** Opens a project from the sidebar and waits for its page. */
async function openProject(w, project) {
  await w.click(w.a, projectLink(project.name), 300);
  await w.a.waitFor(
    `${atPath(projectPath(project.key))} && ${HEADING} === ${js(project.name)} && ${shows(`Ключ ${project.key}`)}`,
    `the page of ${project.key}`,
  );
}

async function fill(w, win, selector, text, delay = 30) {
  await w.click(win, selector, 150);
  await w.type(win, text, delay);
}

async function fillRegistration(w, win, person, password) {
  await fill(w, win, field('Имя'), person.name);
  await fill(w, win, field('Email'), person.email);
  await fill(w, win, field('Пароль'), password, 16);
  await fill(w, win, field('Повторите пароль'), password, 16);
  await w.click(win, TERMS, 250);
}

async function signIn(w, win, person) {
  await fill(w, win, field('Email'), person.email);
  await fill(w, win, LOGIN_PASSWORD, PASSWORD, 16);
  await w.click(win, button('Войти'), 300);
}

export async function scenario(w) {
  const { a, b, sleep, log } = w;
  const { owner, guest } = PEOPLE;

  /* ── the landing page and its button ─────────────────────────────────────────────────────── */
  await a.waitFor(has(button('Зарегистрироваться', 1)), 'the landing page');
  await sleep(700);
  await w.beat('landing');
  await w.hold();
  await a.eval(`window.scrollTo({ top: 620, behavior: 'smooth' })`);
  await sleep(1700);
  await a.eval(`window.scrollTo({ top: 0, behavior: 'smooth' })`);
  await sleep(1100);
  // The button in the hero; the session check behind it sends a guest to the registration.
  await w.click(a, button('Зарегистрироваться', 1), 300);
  await a.waitFor(atPath('/register'), 'the registration page');
  await a.waitFor(has(field('Имя')), 'the registration form');

  /* ── registration: a breached password is refused, a new one is accepted ─────────────────── */
  await w.beat('register');
  await w.hold();
  await fillRegistration(w, a, owner, BREACHED_PASSWORD);
  await w.click(a, button('Создать аккаунт'), 300);
  await a.waitFor(shows('встречался в утечках'), 'the breached-password message');
  await w.beat('weak-password');
  await w.hold();
  for (const label of ['Пароль', 'Повторите пароль']) {
    await w.click(a, field(label), 150);
    await a.eval('document.activeElement.select()');
    await w.type(a, PASSWORD, 16);
  }
  await w.click(a, button('Создать аккаунт'), 300);
  const registered = await a.waitFor(
    `${atPath('/login')} ? 'ok' : ${shows('уже зарегистрирован')} ? 'taken' : null`,
    'the account to be created',
  );
  if (registered === 'taken')
    throw new Error(`${owner.email} already exists: run stand.sh reset first`);
  await a.waitFor(has(LOGIN_PASSWORD), 'the login form');

  /* ── login: no workspaces yet, so the wizard opens ───────────────────────────────────────── */
  await w.beat('login');
  await w.hold();
  await signIn(w, a, owner);
  await a.waitFor(atPath('/workspaces/create'), 'the create-workspace wizard');
  await a.waitFor(has(field('Название')), 'the wizard form');
  await sleep(500);

  /* ── the wizard: name and address, then the invite link ──────────────────────────────────── */
  await w.beat('workspace-create');
  await fill(w, a, field('Название'), WORKSPACE.name, 45);
  await a.waitFor(`(${field('Адрес')}).value === ${js(WORKSPACE.slug)}`, 'the suggested address');
  await w.hold();
  await w.click(a, button('Продолжить'), 300);
  await a.waitFor(shows('Пригласите участников'), 'step 2');
  await a.waitFor(`!!(${INVITE_LINK})?.value`, 'the invite link of step 2');
  await w.beat('workspace-invite-step');
  await w.hold();
  await w.click(a, button('Открыть пространство'), 300);
  await a.waitFor(atPath(`/workspaces/${WORKSPACE.slug}`), 'the workspace page');
  await a.waitFor(has(button('Пригласить')), 'the invite button');
  await sleep(400);

  /* ── the workspace: the invite dialog, the link is copied ────────────────────────────────── */
  await w.beat('dashboard');
  await w.hold();
  await w.click(a, button('Пригласить'), 300);
  await a.waitFor(`!!(${INVITE_LINK})?.value`, 'the invite link');
  await sleep(1200);
  await w.click(a, button('Копировать'), 300);
  await a.waitFor(has(button('Скопировано')), 'the copied state');
  const link = await a.eval(`(${INVITE_LINK}).value`);
  if ((await a.eval('navigator.clipboard.readText()')) !== link)
    throw new Error('the clipboard does not hold the invite link');
  const invitePath = new URL(link).pathname;
  if (new URL(link).origin !== w.base || !/^\/invite\/[\w-]{20,}$/.test(invitePath))
    throw new Error('the invite link is not an invite address of this stand');
  log('invite: the link on screen is in the clipboard');
  await w.beat('link-copied');
  await w.hold();
  // The dialog is closed before the frame narrows: in a narrow window it is a bottom sheet wide
  // enough to show the whole link, and a video should not carry an invite token.
  await w.press(a, 'Escape', 27);
  await a.waitFor(`!document.querySelector('[role="dialog"]')`, 'the dialog to close');
  await sleep(600);

  /* ── the guest: link → login → registration → login → the invite again ───────────────────── */
  await w.setLayout('pair');
  await b.goto(invitePath);
  await b.waitFor(`${atPath('/login')} && location.search.includes('next=')`, 'the login screen');
  await b.waitFor(has(LOGIN_PASSWORD), 'the login form');
  await sleep(500);
  await w.beat('guest-opens');
  await w.hold();
  await w.click(b, button('Зарегистрироваться'), 300);
  await b.waitFor(`${atPath('/register')} && location.search.includes('next=')`, 'registration');
  await b.waitFor(has(field('Имя')), 'the registration form');
  await w.beat('guest-register');
  await w.hold();
  await fillRegistration(w, b, guest, PASSWORD);
  await w.click(b, button('Создать аккаунт'), 300);
  await b.waitFor(`${atPath('/login')} && location.search.includes('next=')`, 'the login screen');
  await b.waitFor(has(LOGIN_PASSWORD), 'the login form');
  await w.beat('guest-login');
  await w.hold();
  await signIn(w, b, guest);
  await b.waitFor(atPath(invitePath), 'the invite page');
  await b.waitFor(has(button('Присоединиться')), 'the invite');
  const invite = await b.eval(`document.querySelector('main, body').innerText`);
  if (!invite.includes(WORKSPACE.name) || !invite.includes('Ваша роль: Участник'))
    throw new Error(`the invite page says: ${invite.replace(/\s+/g, ' ').slice(0, 200)}`);
  await w.beat('guest-invite');
  await w.hold();
  await w.click(b, button('Присоединиться'), 300);
  await b.waitFor(atPath(`/workspaces/${WORKSPACE.slug}`), 'the workspace page in B');
  await b.waitFor(shows(`workspaceSlug = ${WORKSPACE.slug}`), 'the workspace page');
  await sleep(500);

  /* ── joined: the members list has no screen yet, so the api is asked ─────────────────────── */
  const members = await api(w.base, owner, `/api/workspaces/${WORKSPACE.slug}/members`);
  const got = members.map((m) => `${m.name}:${m.role}`).sort();
  const want = [`${owner.name}:OWNER`, `${guest.name}:MEMBER`].sort();
  if (js(got) !== js(want)) throw new Error(`members are ${js(got)}, not ${js(want)}`);
  log(`members: ${got.join(', ')}`);
  await w.beat('joined');
  await w.hold();

  /* ── the same link again: the guest is still signed in and sees that the link is used ────── */
  const again = watch(w, b, 'POST', '/api/auth/refresh');
  await b.send('Page.navigate', { url: `${w.base}${invitePath}` });
  await b.waitFor(
    `${atPath(invitePath)} && ${shows('Ссылка уже использована')}`,
    'the used-link message',
  );
  if (await b.eval(`!!(${button('Присоединиться')})`))
    throw new Error('a used link still offers to join');
  const guestRefresh = await again.settled();
  if (js(guestRefresh) !== '[200]' || again.visited.some((path) => path.startsWith('/login')))
    throw new Error(
      `the guest's load: refresh answers ${js(guestRefresh)}, pages ${js(again.visited)}`,
    );
  await w.beat('used-link');
  await w.hold();
  // Counted over the whole beat: a request the page answered with 401 would refresh once more.
  const guestRefreshAll = again.stop();
  if (js(guestRefreshAll) !== '[200]')
    throw new Error(`the guest's load: a late refresh, answers ${js(guestRefreshAll)}`);
  log('used link: one POST /api/auth/refresh (200), no login page');

  /* ── projects: the empty section and its "+" ─────────────────────────────────────────────── */
  const { web, mobile, taken } = PROJECTS;
  await w.setLayout('solo');
  await a.waitFor(has(NEW_PROJECT), 'the "+" of the projects section');
  const empty = await a.eval(PROJECTS_SECTION);
  if (!/^Проекты\s+Пока нет проектов$/i.test(empty.trim()))
    throw new Error(`the projects section says: ${js(empty)}`);
  if ((await projectsByApi(w)).length) throw new Error('the workspace already has projects');
  // A mark that a reload would wipe: the caption says the list updates without one.
  await a.eval('window.__walkSameDocument = true');
  await w.beat('projects-empty');
  await w.hold();
  await w.click(a, NEW_PROJECT, 300);
  await a.waitFor(atPath(`${projectPath('create')}`), 'the create-project form');
  await a.waitFor(has(field('Название')), 'the form');
  await sleep(400);

  /* ── the first project: the key follows the name ─────────────────────────────────────────── */
  await w.beat('project-create');
  await fill(w, a, field('Название'), web.name, 60);
  await a.waitFor(`(${field('Ключ')}).value === ${js(web.key)}`, 'the suggested key');
  await fill(w, a, field('Описание'), web.description, 40);
  await w.hold();
  await w.click(a, button('Создать проект'), 300);
  await a.waitFor(
    `${atPath(projectPath(web.key))} && ${HEADING} === ${js(web.name)} && ${shows(`Ключ ${web.key}`)} && ${shows(web.description)}`,
    'the project page',
  );
  await checkSidebar(w, [`${web.key} ${web.name}`], web.name);
  if (!(await a.eval('window.__walkSameDocument === true')))
    throw new Error('the page was reloaded on the way to the project');
  await w.beat('project-page');
  await w.hold();

  /* ── the second project: a key typed in lowercase becomes uppercase ──────────────────────── */
  await w.click(a, NEW_PROJECT, 300);
  await a.waitFor(has(field('Название')), 'the form');
  await w.beat('project-second');
  await fill(w, a, field('Название'), mobile.name, 50);
  await a.waitFor(`(${field('Ключ')}).value.length >= 2`, 'a suggested key');
  await w.click(a, field('Ключ'), 150);
  await a.eval('document.activeElement.select()');
  await w.type(a, mobile.typed, 320);
  const typedKey = await a.eval(`(${field('Ключ')}).value`);
  if (typedKey !== mobile.key)
    throw new Error(`"${mobile.typed}" typed, the field has ${typedKey}`);
  await w.hold();
  await w.click(a, button('Создать проект'), 300);
  await a.waitFor(
    `${atPath(projectPath(mobile.key))} && ${HEADING} === ${js(mobile.name)}`,
    'the second project page',
  );
  const both = [`${web.key} ${web.name}`, `${mobile.key} ${mobile.name}`];
  await checkSidebar(w, both, mobile.name);
  await w.beat('project-second-page');
  await w.hold();

  /* ── switching between the two from the sidebar ──────────────────────────────────────────── */
  await openProject(w, web);
  await checkSidebar(w, both, web.name);
  await w.beat('project-switch');
  await w.hold();
  await openProject(w, mobile);
  await checkSidebar(w, both, mobile.name);
  await sleep(1800);

  /* ── a taken key: 409 from the server, the message under the field ───────────────────────── */
  await w.click(a, NEW_PROJECT, 300);
  await a.waitFor(has(field('Название')), 'the form');
  await w.beat('project-key-taken');
  await fill(w, a, field('Название'), taken.name, 45);
  await a.waitFor(`(${field('Ключ')}).value.length >= 2`, 'a suggested key');
  await w.click(a, field('Ключ'), 150);
  await a.eval('document.activeElement.select()');
  await w.type(a, taken.typed, 160);
  await w.hold();
  const create = watch(w, a, 'POST', projectsPath);
  await w.click(a, button('Создать проект'), 300);
  // The message sits in the key's own field block, not in a banner.
  await a.waitFor(
    `(${field('Ключ')}).closest('div:has(> label)')?.innerText.includes('Этот ключ уже занят')`,
    'the taken-key message under the field',
  );
  await create.settled();
  const createAnswers = create.stop();
  if (js(createAnswers) !== '[409]') throw new Error(`the create answers: ${js(createAnswers)}`);
  if (!(await a.eval(atPath(projectPath('create'))))) throw new Error('the form was left');
  if (js([...(await projectsByApi(w))].sort()) !== js([...both].sort()))
    throw new Error('a refused project was created');
  log('taken key: one POST, answer 409, still two projects');
  await w.beat('project-key-refused');
  await w.hold();
  // The form page has no sidebar; the way on is the one the message asks for: another key.
  await a.eval(`(${field('Ключ')}).select()`);
  await w.type(a, taken.retry, 200);
  await w.click(a, button('Создать проект'), 300);
  await a.waitFor(
    `${atPath(projectPath(taken.retryKey))} && ${HEADING} === ${js(taken.name)}`,
    'the third project page',
  );
  const all = [...both, `${taken.retryKey} ${taken.name}`];
  await checkSidebar(w, all, taken.name);
  await sleep(1500);

  /* ── a full reload on a project page: still signed in, same page ─────────────────────────── */
  await w.beat('reload');
  await w.hold();
  await a.eval('window.__walkBeforeReload = true');
  const reload = watch(w, a, 'POST', '/api/auth/refresh');
  await a.send('Page.reload');
  await a.waitFor(
    `!window.__walkBeforeReload && ${atPath(projectPath(taken.retryKey))} && ${HEADING} === ${js(taken.name)}`,
    'the project page after the reload',
  );
  await a.waitFor(
    `(${USER_MENU})?.innerText.includes(${js(owner.name)})`,
    'the name in the header after the reload',
  );
  await checkSidebar(w, all, taken.name);
  const ownerRefresh = await reload.settled();
  if (js(ownerRefresh) !== '[200]' || reload.visited.some((path) => path.startsWith('/login')))
    throw new Error(`the reload: refresh answers ${js(ownerRefresh)}, pages ${js(reload.visited)}`);
  await w.beat('reload-done');
  await w.hold();
  const ownerRefreshAll = reload.stop();
  if (js(ownerRefreshAll) !== '[200]')
    throw new Error(`the reload: a late refresh, answers ${js(ownerRefreshAll)}`);
  log('reload: one POST /api/auth/refresh (200), no login page, same project page');

  /* ── the profile: a new name and a time zone ─────────────────────────────────────────────── */
  await w.beat('profile');
  await w.click(a, USER_MENU, 400);
  await w.click(a, menuItem('Настройки профиля'), 300);
  await a.waitFor(atPath('/settings/profile'), 'the profile page');
  await a.waitFor(`(${field('Имя')})?.value === ${js(owner.name)}`, 'the profile form');
  await w.hold();
  await w.click(a, field('Имя'), 150);
  await a.eval('document.activeElement.select()');
  await w.type(a, owner.renamed, 55);
  await w.click(a, TZ_SELECT, 400);
  await a.waitFor(has(TZ_SEARCH), 'the time zone list');
  await w.type(a, TIME_ZONE.search, 70);
  await sleep(500);
  await w.click(a, tzOption(TIME_ZONE.value), 400);
  await a.waitFor(`(${TZ_SELECT}).innerText.includes(${js(TIME_ZONE.value)})`, 'the chosen zone');
  await w.click(a, button('Сохранить'), 300);
  await a.waitFor(shows('Профиль обновлён'), 'the saved toast');
  await a.waitFor(
    `(${USER_MENU}).getAttribute('aria-label') === ${js(`Меню пользователя ${owner.renamed}`)} && (${USER_MENU}).innerText.includes(${js(owner.renamed)})`,
    'the new name in the header',
  );
  const me = await api(w.base, owner, '/api/auth/me');
  if (me.name !== owner.renamed || me.tz !== TIME_ZONE.value)
    throw new Error(`the api has ${js({ name: me.name, tz: me.tz })}`);
  log(`profile: the api has ${me.name}, ${me.tz}`);
  await w.beat('profile-saved');
  await w.hold();

  /* ── the closing card's claims, through the api ──────────────────────────────────────────── */
  const guestId = members.find((m) => m.role === 'MEMBER').userId;
  const removed = await apiStatus(
    w.base,
    owner,
    'DELETE',
    `/api/workspaces/${WORKSPACE.slug}/members/${guestId}`,
  );
  const left = await api(w.base, owner, `/api/workspaces/${WORKSPACE.slug}/members`);
  if (removed >= 300 || js(left.map((m) => m.role)) !== '["OWNER"]')
    throw new Error(`member removal: ${removed}, left ${js(left.map((m) => m.role))}`);
  const missing = [
    ['GET', '/api/auth/sessions'],
    ['POST', '/api/auth/logout'],
  ];
  for (const [method, path] of missing) {
    const status = await apiStatus(w.base, owner, method, path);
    if (status !== 404) throw new Error(`${method} ${path} answers ${status}: update the card`);
  }
  log(`card: member removal ${removed}, owner alone; no /api/auth/sessions, no /api/auth/logout`);
}
