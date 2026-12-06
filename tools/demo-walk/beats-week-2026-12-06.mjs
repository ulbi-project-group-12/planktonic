// The weekly status video for 30.11–06.12.2026: an opening card with the week's numbers, a walk of
// what shipped on main (channels, sending with status, edit, delete, Markdown toolbar, direct and
// group conversations, the GitHub button), a card for what has no screen, and a closing card with
// what is in review and next week's focus. Same shape as beats-onboarding.mjs; the walk is in
// scenario-week-2026-12-06.mjs.
//
//   pnpm demo:walk --walk week-2026-12-06 --out <dir> --base http://127.0.0.1:58290
//
// The numbers on the cards are counted by hand at recording time (the report's README says how):
// merged PRs from `gh pr list --state merged --search "merged:2026-11-30..2026-12-06"`, tickets
// closed in the week from the tracker's `/api/v1/tickets` (`closed_at`), phases from
// `/api/v1/phases`. People are named by first name only.

/** The people on screen. Fictional, and the addresses end in .invalid, so nothing can be sent. */
export const PEOPLE = {
  owner: { name: 'Вера Тест', email: 'vera@week.invalid' },
  guest: { name: 'Глеб Тест', email: 'gleb@week.invalid' },
  nina: { name: 'Нина Тест', email: 'nina@week.invalid' },
  oleg: { name: 'Олег Тест', email: 'oleg@week.invalid' },
};
export const WORKSPACE = { name: 'Демо-команда', slug: 'demo-week' };
export const PROJECT = { name: 'Веб приложение', key: 'WEB' };
export const CHANNEL = { name: 'релиз', description: 'Готовим демо 1' };

/** What is typed, and what the feed must show for it. */
export const TEXT = {
  // Typed in parts: the toolbar wraps the selected word, then starts a list and a code span.
  intro: 'План на неделю: ',
  bold: 'демо 1',
  item1: 'правка вживую',
  item2: 'релиз ',
  code: 'v0.1',
  edited: 'План на неделю: **демо 1** в пятницу',
  doomed: 'Черновой вариант, сейчас удалю',
  offline: 'Это сообщение ушло со второй попытки',
  dm: 'Глеб, посмотришь PR про выход из группы?',
  dmReply: 'Да, сегодня посмотрю',
  group: 'Всем привет! Здесь обсуждаем демо 1',
};

/** The labels over the windows. */
export const LABELS = {
  a: `Окно A — ${PEOPLE.owner.name.split(' ')[0]}`,
  b: `Окно B — ${PEOPLE.guest.name.split(' ')[0]}`,
};

/** On-screen captions (short, Russian). A caption shows from its first beat to the next one's. */
export const CAPTIONS = {
  opening: 'Planktonic: итоги недели 30.11–06.12.2026',
  login: 'Вход: новая кнопка «Войти через GitHub» (на стенде без OAuth не нажимаем)',
  sidebar: 'Пространство: проект в боковой панели и раздел «Личные сообщения»',
  channelCreate: 'Открытый канал: «+» у проекта — название и описание',
  channelPage: 'Канал создан и сразу появился в боковой панели',
  composer: 'Композер: Markdown-тулбар — жирный, список, код',
  sending: 'Отправка: сообщение сразу в ленте со статусом «Отправляем…»',
  sent: 'Сервер подтвердил: статус пропал, Markdown отрисован',
  edit: 'Правка своего сообщения: меню «…» → «Редактировать»',
  edited: 'Сохранено на сервере, у сообщения отметка «изменено»',
  delete: 'Удаление своего сообщения — с подтверждением',
  deleted: 'На месте текста — «Сообщение удалено»',
  failed: 'Нет сети: «Не отправлено» и кнопка «Повторить»',
  retry: 'Сеть вернулась, «Повторить» — сообщение доставлено один раз',
  dm: 'Личная переписка: «Написать» на странице участников',
  dmLive: 'Глеб открывает переписку и отвечает — у Веры ответ без перезагрузки',
  group: 'Групповая переписка: «+» у личных сообщений, от двух участников',
  groupLive: 'Группа на четверых: Глеб видит её у себя вместе с сообщением',
  infra: 'Тоже смержено на этой неделе, но без экрана для видео',
  next: 'Смержено после записи и план на следующую неделю',
};

/** The beats, in order. `hold` is how long (s) the beat sits on screen before the next action. */
export const BEATS = [
  { id: 'opening', caption: 'opening', hold: 10 },
  { id: 'login', caption: 'login', hold: 3.5 },
  { id: 'sidebar', caption: 'sidebar', hold: 3 },
  { id: 'channel-create', caption: 'channelCreate', hold: 1.5 },
  { id: 'channel-page', caption: 'channelPage', hold: 3 },
  { id: 'composer', caption: 'composer', hold: 2 },
  { id: 'sending', caption: 'sending', hold: 0.2 },
  { id: 'sent', caption: 'sent', hold: 3.5 },
  { id: 'edit', caption: 'edit', hold: 1.5 },
  { id: 'edited', caption: 'edited', hold: 3.5 },
  { id: 'delete', caption: 'delete', hold: 2 },
  { id: 'deleted', caption: 'deleted', hold: 3.5 },
  { id: 'failed', caption: 'failed', hold: 4 },
  { id: 'retry', caption: 'retry', hold: 3.5 },
  { id: 'dm', caption: 'dm', hold: 2.5 },
  { id: 'dm-sent', hold: 2 },
  { id: 'dm-live', caption: 'dmLive', hold: 1.5 },
  { id: 'dm-reply', hold: 3.5 },
  { id: 'group', caption: 'group', hold: 2.5 },
  { id: 'group-page', hold: 2 },
  { id: 'group-live', caption: 'groupLive', hold: 4 },
  { id: 'infra', caption: 'infra', hold: 16 },
  { id: 'next', caption: 'next', hold: 18 },
];

/** The poster is cut one second into this beat. */
export const POSTER = 'sent';

/**
 * Cards shown mid-walk (`w.showCard`): plain text over the whole frame, not a recording. The
 * opening card's numbers: see the header of this file and the report's README.
 */
export const CARDS = {
  opening: {
    caption: 'opening',
    title: 'Planktonic — неделя 30.11–06.12.2026',
    stats: [
      { value: '64', label: 'PR смержено в main' },
      { value: '60', label: 'задач закрыто в трекере' },
      { value: '8', label: 'человек с PR за неделю' },
      { value: '34 / 45', label: 'задач фазы 5 «Каналы и сообщения»' },
    ],
    groups: [
      {
        title: 'Закрыты на неделе — по фазам',
        items: [
          'Фаза 5, каналы и сообщения — 33 · фаза 4, прод и наблюдаемость — 14',
          'Фаза 3, доступ и пространства — 11 (48 из 49) · фаза 8, задачи — 2',
        ],
      },
      {
        title: 'PR этой недели',
        items: ['Alexandr, Andrew, Andrey, Denis, Murad, Olya, Tatiana, Vlad'],
      },
    ],
    note: 'Дальше — живой стенд с main: web, две копии api, Postgres и Redis, без моков. Люди на экране выдуманные.',
  },
  infra: {
    caption: 'infra',
    title: 'Смержено, но в видео не показано',
    groups: [
      {
        title: 'Прод и наблюдаемость (фаза 4)',
        items: [
          'Сервер: HTTPS, firewall только для Cloudflare; staging с каждого зелёного main, прод — по релизу',
          'Релиз: smoke-проверка каждой реплики api и откат, репетиция на rc-теге',
          'Grafana из git, логи контейнеров в Loki через Alloy, метрики realtime по инстансам',
          'GlitchTip: ошибки api и web через Sentry SDK, без текстов сообщений; секреты вырезаны из логов',
        ],
      },
      {
        title: 'Есть экран, но нужен внешний сервис или долгий сценарий',
        items: [
          'Вход по ссылке и коду из письма, подтверждение почты, устройства и завершение сеансов',
          'Закрытые каналы: приглашения, выход, админы канала; архив канала; задачи проекта по ключу',
          'EN/RU для всего интерфейса и писем — в видео русский; длинная лента виртуализирована',
        ],
      },
    ],
  },
};

/** The closing card. */
export const CARD = {
  beat: 'next',
  caption: 'next',
  title: 'После записи и дальше',
  groups: [
    {
      title: 'Смержено после записи — открытых PR нет',
      items: [
        '#145 — e2e: вход по ссылке из письма через Mailpit · #147 — e2e: русская локаль',
        '#146 — Markdown-тулбар: пограничные случаи · #148 — выход из групповой переписки',
        '#149 — админы канала, проекта и пространства удаляют чужие сообщения: «удалено администратором»',
        'Новое из ревью: настоящий IP посетителя за прокси (UL-476), токен приглашения не в логах (UL-477)',
      ],
    },
    {
      title: 'Следующая неделя, 07–13.12: закрываем фазу 5 к демо 1',
      items: [
        'Правка и удаление вживую; неотправленное переживает перезагрузку',
        'Скролл: автоследование и «↓ N новых»; баннер переподключения',
        'E2E демо 1 на двух инстансах, репетиция демо, релиз v0.1',
        'Старт фаз 7 «Файлы» и 8 «Задачи из обсуждений»; с 14.12 — фаза 6 «Живой чат»',
      ],
    },
  ],
};

/** The click-through demo: one step per still (`<beat>:<tag>`, see beats.mjs). */
export const GUIDE = {
  title: 'Неделя 30.11–06.12.2026: каналы, сообщения и переписки',
  lede: 'Живой стенд с main: web и две копии api за Traefik, Postgres и Redis, без моков. Окно A — Вера, окно B — Глеб; это разные профили браузера. Люди и адреса почты выдуманные.',
  steps: [
    { still: 'opening:open', text: 'Цифры недели: PR, закрытые задачи, прогресс фаз.' },
    {
      still: 'login:open',
      text: 'Страница входа: почта и пароль, ссылка из письма и новая кнопка «Войти через GitHub». На стенде нет OAuth-приложения, поэтому кнопку только показываем.',
    },
    {
      still: 'sidebar:open',
      text: 'Пространство: в боковой панели проект и раздел «Личные сообщения» с кнопкой «+».',
    },
    {
      still: 'channel-create:before-click#3',
      text: 'Новый открытый канал в проекте: название и описание.',
    },
    { still: 'channel-page:open', text: 'Канал создан: он уже в боковой панели, лента пуста.' },
    {
      still: 'composer:before-click#3',
      text: 'Композер: слово выделено, «Жирный» обернул его в **…**.',
    },
    {
      still: 'sending:open',
      text: 'Отправлено: сообщение сразу в ленте, рядом статус «Отправляем…».',
    },
    {
      still: 'sent:open',
      text: 'Сервер подтвердил: статуса нет, жирный, список и код отрисованы.',
    },
    { still: 'edit:open', text: 'Меню «…» у своего сообщения: «Редактировать» и «Удалить».' },
    { still: 'edited:open', text: 'Правка сохранена: у сообщения отметка «изменено».' },
    { still: 'delete:open', text: 'Удаление спрашивает подтверждение.' },
    { still: 'deleted:open', text: 'Вместо текста — «Сообщение удалено».' },
    {
      still: 'failed:open',
      text: 'Сеть отключена только у этой страницы: «Не отправлено: нет подключения к интернету» и «Повторить».',
    },
    {
      still: 'retry:open',
      text: 'Сеть вернулась, нажали «Повторить»: сообщение в ленте один раз.',
    },
    { still: 'dm:open', text: 'Страница участников: у каждого кнопка «Написать».' },
    { still: 'dm-sent:open', text: 'Личная переписка с Глебом: Вера пишет первой.' },
    {
      still: 'dm-live:open',
      text: 'Справа Глеб: переписка в его боковой панели, сообщение Веры на месте.',
    },
    { still: 'dm-reply:open', text: 'Глеб ответил — у Веры ответ появился без перезагрузки.' },
    {
      still: 'group:open',
      text: '«Новая групповая переписка»: отмечены Глеб, Нина и Олег.',
    },
    { still: 'group-page:open', text: 'Группа создана, Вера пишет первое сообщение.' },
    { still: 'group-live:open', text: 'У Глеба группа тоже есть — и сообщение в ней.' },
    { still: 'infra:open', text: 'Что смержено, но не показано вживую.' },
    { still: 'next:open', text: 'PR на ревью и план следующей недели.' },
  ],
};
