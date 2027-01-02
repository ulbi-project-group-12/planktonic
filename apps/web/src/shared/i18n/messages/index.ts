// Generated layout, edited by hand only to add a namespace (see config.ts NAMESPACES).
import type { Locale, Namespace } from '../config';
import enCommon from '../../../../messages/en/common.json';
import enLayout from '../../../../messages/en/layout.json';
import enUi from '../../../../messages/en/ui.json';
import enErrors from '../../../../messages/en/errors.json';
import enLanding from '../../../../messages/en/landing.json';
import enAuth from '../../../../messages/en/auth.json';
import enLegal from '../../../../messages/en/legal.json';
import enAccount from '../../../../messages/en/account.json';
import enInvite from '../../../../messages/en/invite.json';
import enWorkspace from '../../../../messages/en/workspace.json';
import enProject from '../../../../messages/en/project.json';
import enMembers from '../../../../messages/en/members.json';
import enChannel from '../../../../messages/en/channel.json';
import enChat from '../../../../messages/en/chat.json';
import enTask from '../../../../messages/en/task.json';
import enSearch from '../../../../messages/en/search.json';
import enAdmin from '../../../../messages/en/admin.json';
import enAi from '../../../../messages/en/ai.json';
import ruCommon from '../../../../messages/ru/common.json';
import ruLayout from '../../../../messages/ru/layout.json';
import ruUi from '../../../../messages/ru/ui.json';
import ruErrors from '../../../../messages/ru/errors.json';
import ruLanding from '../../../../messages/ru/landing.json';
import ruAuth from '../../../../messages/ru/auth.json';
import ruLegal from '../../../../messages/ru/legal.json';
import ruAccount from '../../../../messages/ru/account.json';
import ruInvite from '../../../../messages/ru/invite.json';
import ruWorkspace from '../../../../messages/ru/workspace.json';
import ruProject from '../../../../messages/ru/project.json';
import ruMembers from '../../../../messages/ru/members.json';
import ruChannel from '../../../../messages/ru/channel.json';
import ruChat from '../../../../messages/ru/chat.json';
import ruTask from '../../../../messages/ru/task.json';
import ruSearch from '../../../../messages/ru/search.json';
import ruAdmin from '../../../../messages/ru/admin.json';
import ruAi from '../../../../messages/ru/ai.json';

/**
 * Every UI string, typed by the English catalog (the default locale): `useTranslations` and
 * `getTranslations` only accept keys that exist there. That Russian has exactly the same keys
 * is checked by messages.test.ts.
 */
export const enMessages = {
  common: enCommon,
  layout: enLayout,
  ui: enUi,
  errors: enErrors,
  landing: enLanding,
  auth: enAuth,
  legal: enLegal,
  account: enAccount,
  invite: enInvite,
  workspace: enWorkspace,
  project: enProject,
  members: enMembers,
  channel: enChannel,
  chat: enChat,
  task: enTask,
  search: enSearch,
  admin: enAdmin,
  ai: enAi,
} satisfies Record<Namespace, unknown>;

export type Messages = typeof enMessages;

export const messages: Record<Locale, Messages> = {
  en: enMessages,
  ru: {
    common: ruCommon,
    layout: ruLayout,
    ui: ruUi,
    errors: ruErrors,
    landing: ruLanding,
    auth: ruAuth,
    legal: ruLegal,
    account: ruAccount,
    invite: ruInvite,
    workspace: ruWorkspace,
    project: ruProject,
    members: ruMembers,
    channel: ruChannel,
    chat: ruChat,
    task: ruTask,
    search: ruSearch,
    admin: ruAdmin,
    ai: ruAi,
  },
};
