// The Russian of the eval workspace outside its chat (UL-400): names, tasks and decisions.

export const EVAL_USER_NAMES = { A: 'Анна', B: 'Борис', C: 'Вика', D: 'Дима' } as const;

export const EVAL_PROJECT_NAMES = { APP: 'Приложение', PLAT: 'Платформа' } as const;

/** `[project, number, column, title, source message]` */
export const EVAL_TASKS = [
  [0, 1, 1, 'Фоновые задачи на BullMQ', 'queue-why'],
  [0, 2, 0, 'Черновики сообщений переживают перезагрузку', null],
  [1, 1, 3, 'Очистка старых образов после деплоя', 'deploy-root'],
  [1, 2, 0, 'Проверять восстановление бэкапа раз в квартал', 'backup'],
] as const;

/** Two decisions about one thing: the second replaced the first. */
export const EVAL_DECISIONS = {
  old: {
    title: 'Файлы храним в MinIO',
    body: 'MinIO рядом с базой, отдача по presigned URL.',
  },
  current: {
    title: 'Файлы храним в SeaweedFS',
    body: 'Тот же S3 API, community-версию MinIO перестали поддерживать.',
    supersedeReason: 'MinIO community больше не поддерживается',
  },
} as const;

export const EVAL_STANDUP_QUESTION = 'Что сделано и что дальше?';
