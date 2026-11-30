import { PRODUCT_DISPLAY_NAME } from '@app/config/product';

/**
 * The Russian landing — the reference dictionary: its shape is `LandingDictionary`, so every
 * other language must have exactly these keys, or the typecheck fails.
 */
export const ru = {
  meta: {
    title: `${PRODUCT_DISPLAY_NAME} — рабочий мессенджер для команд разработки`,
    description:
      'Каналы и ветки обсуждений, задачи прямо из переписки, канбан и интеграция с GitHub — в одном месте.',
    ogLocale: 'ru_RU',
  },
  header: {
    sectionsLabel: 'Разделы лендинга',
    howLink: 'Как это работает',
    featuresLink: 'Возможности',
  },
  languageSwitcher: {
    label: 'Язык',
    options: {
      ru: { short: 'RU', name: 'Русский' },
      en: { short: 'EN', name: 'English' },
    },
  },
  theme: {
    trigger: 'Тема оформления',
    light: 'Светлая',
    dark: 'Тёмная',
    system: 'Как в системе',
  },
  cta: {
    signUp: 'Зарегистрироваться',
    logIn: 'Войти',
    sessionErrorTitle: 'Не удалось проверить сессию',
    sessionErrorDescription: 'Проверьте подключение к сети и попробуйте ещё раз.',
  },
  hero: {
    title: 'Обсуждения, задачи и код — в одном месте',
    lead: `${PRODUCT_DISPLAY_NAME} — рабочий мессенджер для команд разработки: каналы и ветки обсуждений, задачи прямо из переписки, канбан и интеграция с GitHub.`,
    note: 'Создайте пространство за минуту и пригласите команду ссылкой',
  },
  mockup: {
    channel: '# разработка',
    members: '4 участника',
    first: {
      name: 'Анна Смирнова',
      time: '12:41',
      text: 'Приложение падает при загрузке аватаров у новых пользователей. У кого-нибудь воспроизводится?',
    },
    second: {
      name: 'Игорь Волков',
      time: '12:43',
      text: 'Да, воспроизвёл. Создаю задачу прямо из этого сообщения.',
    },
    task: {
      title: 'Починить загрузку аватаров',
      meta: 'Игорь Волков · В работе · ветка fix/avatars',
    },
    github: {
      time: '12:58',
      text: 'PR #128 открыт: fix avatar upload — ветка fix/avatars',
    },
  },
  steps: {
    title: 'Как это работает',
    lead: 'Основной сценарий: от обсуждения в чате до влитого кода — без потери контекста',
    items: {
      discuss: {
        title: 'Обсудите',
        text: 'Обсудите задачу в канале или ветке — контекст не теряется в потоке сообщений.',
      },
      create: {
        title: 'Создайте',
        text: 'Одно действие — и сообщение стало задачей с контекстом обсуждения.',
      },
      take: {
        title: 'Возьмите в работу',
        text: 'Назначьте исполнителя и двигайте карточку по канбану проекта.',
      },
      pullRequest: {
        title: 'Откройте PR',
        text: 'Ветки, пул-реквесты и статусы ревью подтягиваются из GitHub автоматически.',
      },
      result: {
        title: 'Узнайте результат',
        text: 'Уведомление о ревью и мерже приходит в тот же чат, где всё началось.',
      },
    },
  },
  features: {
    title: 'Возможности',
    lead: 'Всё, что нужно команде разработки для работы в одном инструменте',
    items: {
      channels: {
        title: 'Каналы и ветки',
        text: 'Открытые и закрытые каналы, а ветки обсуждений не дают темам потеряться в общем потоке.',
      },
      tasks: {
        title: 'Задачи из сообщений',
        text: 'Любое сообщение становится задачей — с исполнителем, сроком и ссылкой на обсуждение.',
      },
      kanban: {
        title: 'Канбан проекта',
        text: 'Доска задач внутри проекта: от бэклога до релиза, без отдельного трекера.',
      },
      github: {
        title: 'Интеграция с GitHub',
        text: 'Пул-реквесты, ревью и статусы CI видны прямо в обсуждении задачи.',
      },
      standups: {
        title: 'Асинхронные стендапы',
        text: 'Команда отчитывается письменно, когда удобно, — без созвонов и перерывов.',
      },
      assistant: {
        title: 'ИИ-помощник',
        text: 'Резюме длинных веток и черновики задач по контексту обсуждения.',
      },
    },
  },
  closing: {
    title: `Соберите команду в ${PRODUCT_DISPLAY_NAME}`,
    lead: 'Создайте пространство за минуту и пригласите команду ссылкой',
  },
  footer: {
    tagline: `${PRODUCT_DISPLAY_NAME} — рабочий мессенджер для команд`,
    navLabel: 'Вход и регистрация',
    logIn: 'Войти',
    register: 'Регистрация',
  },
};

/** Every landing text, by key; the values are plain strings in any language. */
export type LandingDictionary = typeof ru;
