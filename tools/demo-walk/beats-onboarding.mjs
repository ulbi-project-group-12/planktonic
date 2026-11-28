// The script of the onboarding video: from the landing page to a workspace with two members and
// its first projects, on the real api (no mocks). Same shape as beats.mjs; scenario-onboarding.mjs plays it.
//
//   pnpm demo:walk --walk onboarding --out <dir> --base http://127.0.0.1:58290

/** The people on screen. Fictional, and the addresses end in .invalid, so nothing can be sent. */
export const PEOPLE = {
  owner: { name: 'Вера Тест', renamed: 'Вера Владелец', email: 'vera@demo.invalid' },
  guest: { name: 'Глеб Гость', email: 'gleb@demo.invalid' },
};
export const WORKSPACE = { name: 'Демо-команда', slug: 'demo-komanda' };
/**
 * The owner's projects. The first key is the one the form suggests from the name; the second is
 * typed by hand in lowercase (`typed`) and the field makes it `key`. `taken` is a third project:
 * its hand-typed key repeats the second one's and is refused, `retry` is then accepted.
 */
export const PROJECTS = {
  web: { name: 'Веб приложение', key: 'VP', description: 'Сайт и личный кабинет' },
  mobile: { name: 'Мобильное приложение', typed: 'mob', key: 'MOB' },
  taken: { name: 'Мобильная версия', typed: 'mob', key: 'MOB', retry: 'mv', retryKey: 'MV' },
};
/** The zone the owner picks in the profile; Chrome itself runs in UTC (scenario `chromeEnv`). */
export const TIME_ZONE = { search: 'Berlin', value: 'Europe/Berlin' };

/** The labels over the windows. */
export const LABELS = {
  a: `Окно A — ${PEOPLE.owner.name.split(' ')[0]}, владелец`,
  b: `Окно B — ${PEOPLE.guest.name.split(' ')[0]}, гость`,
};

/** On-screen captions (short, Russian). A caption shows from its first beat to the next one's. */
export const CAPTIONS = {
  landing: 'Главная страница: лендинг и кнопка «Зарегистрироваться»',
  register: 'Регистрация: пароль из утечек не проходит, нужен свой, от 15 символов',
  login: 'Вход. Пространств ещё нет — сразу открывается мастер создания',
  workspace: 'Мастер пространства: название и адрес, затем ссылка-приглашение',
  invite: 'Владелец приглашает из пространства: роль и одноразовая ссылка',
  guest: 'Гость открывает ссылку: регистрация, вход — и он снова на приглашении',
  joined: 'Гость присоединился. По API в пространстве двое: владелец и участник',
  usedLink: 'Та же ссылка второй раз: гость всё ещё вошёл и видит «Ссылка уже использована»',
  projects: 'Проекты: раздел в боковой панели пока пуст, «+» открывает форму',
  projectCreate: 'Новый проект: ключ подставился из названия',
  projectPage: 'Проект создан: открыта его страница, в панели он уже есть — без перезагрузки',
  projectSecond: 'Второй проект: ключ набран строчными, поле само делает его заглавным',
  projectSwitch: 'Переключение между проектами — из боковой панели',
  keyTaken: 'Занятый ключ: сервер отвечает 409, ошибка — под полем «Ключ»',
  reload: 'Перезагрузка страницы: сессия восстановилась, владелец на той же странице',
  profile: 'Профиль: имя и часовой пояс сохраняются на сервере, имя в шапке обновляется',
  next: 'Что уже готово, но пока без экрана',
};

/** The beats, in order. `hold` is how long (s) the beat sits on screen before the next action. */
export const BEATS = [
  { id: 'landing', caption: 'landing', hold: 3 },
  { id: 'register', caption: 'register', hold: 1.5 },
  { id: 'weak-password', hold: 3.5 },
  { id: 'login', caption: 'login', hold: 1.5 },
  { id: 'workspace-create', caption: 'workspace', hold: 2 },
  { id: 'workspace-invite-step', hold: 3.5 },
  { id: 'dashboard', caption: 'invite', hold: 2 },
  { id: 'link-copied', hold: 3 },
  { id: 'guest-opens', caption: 'guest', hold: 2.5 },
  { id: 'guest-register', hold: 1 },
  { id: 'guest-login', hold: 1 },
  { id: 'guest-invite', hold: 3.5 },
  { id: 'joined', caption: 'joined', hold: 4.5 },
  { id: 'used-link', caption: 'usedLink', hold: 4.5 },
  { id: 'projects-empty', caption: 'projects', hold: 3 },
  { id: 'project-create', caption: 'projectCreate', hold: 2 },
  { id: 'project-page', caption: 'projectPage', hold: 4.5 },
  { id: 'project-second', caption: 'projectSecond', hold: 2.5 },
  { id: 'project-second-page', hold: 2.5 },
  { id: 'project-switch', caption: 'projectSwitch', hold: 2 },
  { id: 'project-key-taken', caption: 'keyTaken', hold: 1 },
  { id: 'project-key-refused', hold: 3.5 },
  { id: 'reload', caption: 'reload', hold: 1.5 },
  { id: 'reload-done', hold: 4 },
  { id: 'profile', caption: 'profile', hold: 1.5 },
  { id: 'profile-saved', hold: 4.5 },
  { id: 'next', caption: 'next', hold: 8 },
];

/** The poster is cut one second into this beat. */
export const POSTER = 'guest-invite';

/**
 * The closing card. Plain text, not a recording: work that is merged but has no screen to show
 * (or a screen whose api is not merged yet). The walk never fakes a screen for these.
 */
export const CARD = {
  beat: 'next',
  caption: 'next',
  title: 'Готово, но в видео не показано',
  groups: [
    {
      title: 'Работает в API, экрана ещё нет',
      items: [
        'Участники пространства: список, смена роли, удаление — /api/workspaces/:slug/members',
        'Метрики Prometheus: /metrics на отдельном внутреннем порту api',
      ],
    },
    {
      title: 'Готовый компонент, пока не на страницах',
      items: ['Markdown: безопасный рендер текста сообщений (есть в Storybook)'],
    },
    {
      title: 'Экран есть, серверной части ещё нет',
      items: [
        'Устройства и сеансы — /api/auth/sessions',
        'Выход с завершением сеанса на сервере — /api/auth/logout',
      ],
    },
  ],
  note: 'В видео — только то, что работает на main с настоящим API, без моков.',
};

/** The click-through demo: one step per still (`<beat>:<tag>`, see beats.mjs). */
export const GUIDE = {
  title: 'От лендинга до пространства с участниками и проектами',
  lede: 'Живой стенд: web и две копии api за Traefik, Postgres и Redis, без моков. Окно A — владелец, окно B — гость; это разные профили браузера. Люди и адреса почты выдуманные.',
  steps: [
    {
      still: 'landing:open',
      text: 'Главная страница — лендинг. Кнопка «Зарегистрироваться» ведёт гостя на регистрацию.',
    },
    {
      still: 'register:before-click#5',
      text: 'Регистрация: имя, почта, пароль дважды и согласие с условиями.',
    },
    {
      still: 'weak-password:open',
      text: 'Пароль из известных утечек сервер не принимает и говорит об этом у поля.',
    },
    {
      still: 'weak-password:before-click#3',
      text: 'Свой пароль от 15 символов — аккаунт создаётся.',
    },
    { still: 'login:before-click#3', text: 'Вход с той же почтой и паролем.' },
    {
      still: 'workspace-create:before-click#2',
      text: 'Пространств ещё нет, поэтому сразу открылся мастер. Адрес подставился из названия.',
    },
    {
      still: 'workspace-invite-step:open',
      text: 'Шаг 2: пространство создано, готова одноразовая ссылка-приглашение.',
    },
    {
      still: 'dashboard:open',
      text: 'Страница пространства пока заглушка, но приглашать из неё уже можно.',
    },
    {
      still: 'link-copied:open',
      text: 'Окно «Пригласить»: роль участника и ссылка. Ссылка скопирована.',
    },
    {
      still: 'guest-opens:open',
      text: 'Гость открывает ссылку в своём браузере. Он не вошёл — его просят войти.',
    },
    {
      still: 'guest-register:before-click#5',
      text: 'Аккаунта у гостя нет: он регистрируется. Адрес приглашения не теряется.',
    },
    { still: 'guest-login:before-click#3', text: 'Гость входит.' },
    {
      still: 'guest-invite:open',
      text: 'После входа он снова на приглашении: пространство и роль, с которой его зовут.',
    },
    {
      still: 'joined:open',
      text: 'Гость в пространстве. Прогон проверил по API: участников двое, владелец и участник.',
    },
    {
      still: 'used-link:open',
      text: 'Ту же ссылку открыли второй раз. Входить заново не пришлось: сессия пережила загрузку страницы. Ссылка уже использована.',
    },
    {
      still: 'projects-empty:open',
      text: 'Владелец: в боковой панели раздел «Проекты», пока пустой, и кнопка «+».',
    },
    {
      still: 'project-create:before-click#3',
      text: 'Форма проекта: название набрано — ключ подставился сам. Ниже описание.',
    },
    {
      still: 'project-page:open',
      text: 'Проект создан: открыта его страница, в панели он уже есть и подсвечен, страница не перезагружалась.',
    },
    {
      still: 'project-second:before-click#3',
      text: 'Второй проект: ключ набран руками строчными буквами — поле сделало его заглавным.',
    },
    {
      still: 'project-second-page:open',
      text: 'В панели два проекта, порядок — как отдаёт API: по названию.',
    },
    {
      still: 'project-switch:open',
      text: 'Клик по проекту в панели открывает его страницу, подсветка переезжает.',
    },
    {
      still: 'project-key-refused:open',
      text: 'Ключ уже занят: сервер ответил 409, сообщение — под полем «Ключ». Проектов по-прежнему два; с другим ключом проект создаётся.',
    },
    {
      still: 'reload-done:open',
      text: 'Страница перезагружена целиком: один запрос на обновление сессии — и владелец на той же странице.',
    },
    {
      still: 'profile:before-click#4',
      text: 'Владелец меняет имя в настройках профиля.',
    },
    {
      still: 'profile:before-click#5',
      text: 'И выбирает часовой пояс: список с поиском.',
    },
    {
      still: 'profile-saved:open',
      text: 'Сохранено на сервере: «Профиль обновлён», в шапке уже новое имя.',
    },
    {
      still: 'next:open',
      text: 'Что ещё готово, но пока без экрана, — и чему не хватает серверной части.',
    },
  ],
};
