import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { LandingDictionary } from './ru';

/** The English landing: written for English readers, not translated word for word. */
export const en: LandingDictionary = {
  meta: {
    title: `${PRODUCT_DISPLAY_NAME} — the work messenger for development teams`,
    description:
      'Channels and threads, tasks created straight from the conversation, a kanban board and GitHub integration — all in one place.',
    ogLocale: 'en_US',
  },
  header: {
    sectionsLabel: 'Page sections',
    howLink: 'How it works',
    featuresLink: 'Features',
  },
  languageSwitcher: {
    label: 'Language',
    options: {
      ru: { short: 'RU', name: 'Русский' },
      en: { short: 'EN', name: 'English' },
    },
  },
  theme: {
    trigger: 'Color theme',
    light: 'Light',
    dark: 'Dark',
    system: 'System',
  },
  cta: {
    signUp: 'Sign up',
    logIn: 'Log in',
    sessionErrorTitle: 'Couldn’t check your session',
    sessionErrorDescription: 'Check your internet connection and try again.',
  },
  hero: {
    title: 'Discussions, tasks and code — all in one place',
    lead: `${PRODUCT_DISPLAY_NAME} is a work messenger built for development teams: channels and threads, tasks created right from the conversation, a kanban board and GitHub integration.`,
    note: 'Set up a workspace in a minute and invite your team with a link',
  },
  mockup: {
    channel: '# development',
    members: '4 members',
    first: {
      name: 'Emma Clarke',
      time: '12:41 PM',
      text: 'The app crashes when new users upload an avatar. Can anyone reproduce it?',
    },
    second: {
      name: 'Liam Ortiz',
      time: '12:43 PM',
      text: 'Yep, reproduced. Creating a task right from this message.',
    },
    task: {
      title: 'Fix avatar uploads',
      meta: 'Liam Ortiz · In progress · branch fix/avatars',
    },
    github: {
      time: '12:58 PM',
      text: 'PR #128 opened: fix avatar upload — branch fix/avatars',
    },
  },
  steps: {
    title: 'How it works',
    lead: 'The core flow: from a chat discussion to merged code, without losing context',
    items: {
      discuss: {
        title: 'Discuss',
        text: 'Talk the task through in a channel or a thread — the context stays out of the noise.',
      },
      create: {
        title: 'Create',
        text: 'One action turns a message into a task that keeps the whole discussion attached.',
      },
      take: {
        title: 'Pick it up',
        text: 'Assign someone and move the card across the project’s kanban board.',
      },
      pullRequest: {
        title: 'Open a PR',
        text: 'Branches, pull requests and review status flow in from GitHub automatically.',
      },
      result: {
        title: 'Get the result',
        text: 'Review and merge notifications land in the same chat where it all started.',
      },
    },
  },
  features: {
    title: 'Features',
    lead: 'Everything a development team needs, in one tool',
    items: {
      channels: {
        title: 'Channels and threads',
        text: 'Public and private channels, with threads that keep every topic from drowning in the main feed.',
      },
      tasks: {
        title: 'Tasks from messages',
        text: 'Any message can become a task — with an assignee, a due date and a link back to the discussion.',
      },
      kanban: {
        title: 'Project kanban',
        text: 'A task board inside every project, from backlog to release — no separate tracker needed.',
      },
      github: {
        title: 'GitHub integration',
        text: 'Pull requests, reviews and CI status show up right in the task’s discussion.',
      },
      standups: {
        title: 'Async standups',
        text: 'The team posts updates in writing, whenever it suits them — no calls, no interruptions.',
      },
      assistant: {
        title: 'AI assistant',
        text: 'Summaries of long threads and task drafts built from the discussion’s context.',
      },
    },
  },
  closing: {
    title: `Bring your team together in ${PRODUCT_DISPLAY_NAME}`,
    lead: 'Set up a workspace in a minute and invite your team with a link',
  },
  footer: {
    tagline: `${PRODUCT_DISPLAY_NAME} — the work messenger for teams`,
    navLabel: 'Log in and sign up',
    logIn: 'Log in',
    register: 'Sign up',
  },
};
