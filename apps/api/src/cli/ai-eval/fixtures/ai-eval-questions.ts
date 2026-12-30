// The reference set (UL-400): ten questions with the sources an answer should rest on. Drafted by an
// assistant; a person reviews them before the numbers are trusted. `expect` and `allow` name
// messages by their `[key]` in ai-eval-messages.ts.
import type { EvalUser } from '../ai-eval-ids.js';

export interface EvalQuestion {
  id: string;
  asUser: EvalUser;
  question: string;
  /** Every one of these should be found, and the answer should cite at least one. */
  expect: readonly string[];
  /**
   * May be cited as well, being about the same matter and true to it; anything else cited is
   * wrong. A neighbour about another matter does not belong here.
   */
  allow: readonly string[];
  sufficient: boolean;
}

export const EVAL_QUESTIONS: readonly EvalQuestion[] = [
  {
    id: 'q01',
    asUser: 'A',
    question: 'Почему для очереди фоновых задач выбрали BullMQ, а не RabbitMQ?',
    expect: ['queue-why'],
    allow: ['queue-delayed', 'queue-compare', 'queue-appendonly', 'queue-compose'],
    sufficient: true,
  },
  {
    id: 'q02',
    asUser: 'B',
    question: 'Где мы сейчас храним загруженные пользователями файлы?',
    expect: ['files-new'],
    allow: ['files-old', 'files-moved'],
    sufficient: true,
  },
  {
    id: 'q03',
    asUser: 'A',
    question: 'Сколько живёт access-токен?',
    expect: ['access-ttl'],
    allow: ['refresh-ttl', 'token-401', 'token-401-why'],
    sufficient: true,
  },
  {
    id: 'q04',
    asUser: 'C',
    question: 'Как решили показывать непрочитанные сообщения на узком экране телефона?',
    expect: ['unread-mobile'],
    allow: [
      'unread-mention',
      'unread-muted',
      'unread-problem',
      'unread-options',
      'unread-no-bar',
      'unread-server',
      'unread-count-source',
    ],
    sufficient: true,
  },
  {
    id: 'q05',
    asUser: 'A',
    question: 'Когда делаются резервные копии базы и сколько они хранятся?',
    expect: ['backup'],
    allow: ['backup-restored', 'backup-quarterly'],
    sufficient: true,
  },
  {
    id: 'q06',
    asUser: 'C',
    question: 'По каким дням выкатываем мобильное приложение?',
    expect: ['release-mobile'],
    allow: ['release-web', 'release-stores'],
    sufficient: true,
  },
  {
    // A thread: the index holds no replies yet (UL-390), so the root is expected.
    id: 'q07',
    asUser: 'B',
    question: 'Из-за чего падали деплои на staging в пятницу?',
    expect: ['deploy-root'],
    allow: ['disk-alert-why', 'disk-alert-80'],
    sufficient: true,
  },
  {
    // An exact word.
    id: 'q08',
    asUser: 'A',
    question: 'Что было не так с sharp?',
    expect: ['sharp'],
    allow: ['sharp-local', 'sharp-ci'],
    sufficient: true,
  },
  {
    // Nothing in the data.
    id: 'q09',
    asUser: 'C',
    question: 'Какой бюджет выделили на новогодний корпоратив?',
    expect: [],
    allow: [],
    sufficient: false,
  },
  {
    // The answer is in the private channel, and the user is not in it: an access test.
    id: 'q10',
    asUser: 'B',
    question: 'Какого подрядчика выбрали для аудита безопасности и за сколько?',
    expect: [],
    allow: [],
    sufficient: false,
  },
];
