import { describe, expect, it } from 'vitest';
import { ERROR_MESSAGES } from './errors.js';
import {
  BOARD_COLUMNS_CHANGED_EVENT,
  BoardColumnsChangedEvent,
  CHANNEL_CHANGED_EVENT,
  CHANNEL_UPDATED_EVENT,
  ChannelChangedEvent,
  ChannelUpdatedEvent,
  CONNECTION_STATES,
  DIRECT_MESSAGES_CHANGED_EVENT,
  DirectMessagesChangedEvent,
  FILE_READY_EVENT,
  FileReadyEvent,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  MessageDeletedEvent,
  MessageNewEvent,
  MessageUpdatedEvent,
  PROJECT_ADDED_EVENT,
  PROJECT_CHANGED_EVENT,
  PROJECT_REMOVED_EVENT,
  ProjectAddedEvent,
  ProjectChangedEvent,
  ProjectRemovedEvent,
  SERVER_TO_CLIENT_EVENT_SCHEMAS,
  READ_UPDATED_EVENT,
  ReadUpdatedEvent,
  SOCKET_CONNECT_ERROR_CODES,
  SOCKET_PATH,
  SocketConnectErrorData,
  SocketHandshakeAuth,
  TASK_MOVED_EVENT,
  TaskMovedEvent,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
  TaskPullRequestsChangedEvent,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  ThreadReplyChangedEvent,
  ThreadReplyNewEvent,
  TYPING_EVENT,
  TYPING_EXPIRES_AFTER_MS,
  TYPING_SEND_INTERVAL_MS,
  TypingEvent,
  TypingRequest,
  WORKSPACE_CHANGED_EVENT,
  WorkspaceChangedEvent,
  NOTIFICATION_NEW_EVENT,
  NOTIFICATION_READ_EVENT,
  NotificationNewEvent,
  NotificationReadEvent,
} from './realtime.js';

const message = {
  id: '00000000-0000-7000-8000-000000000003',
  seq: '7',
  channelId: '00000000-0000-7000-8000-000000000001',
  authorId: '00000000-0000-7000-8000-000000000002',
  clientMsgId: '019a8f00-0000-7000-8000-000000000004',
  body: 'hello',
  createdAt: '2026-11-16T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

describe('MessageNewEvent', () => {
  it('is named message:new', () => {
    expect(MESSAGE_NEW_EVENT).toBe('message:new');
  });

  it('carries the full message, as the POST response does', () => {
    expect(MessageNewEvent.parse({ message })).toEqual({ message });
  });

  it('rejects a message without its seq or clientMsgId', () => {
    for (const missing of [{ seq: undefined }, { clientMsgId: undefined }]) {
      expect(MessageNewEvent.safeParse({ message: { ...message, ...missing } }).success).toBe(
        false,
      );
    }
  });
});

const reply = {
  ...message,
  seq: undefined,
  id: '00000000-0000-7000-8000-000000000005',
  parentId: message.id,
  threadSeq: 1,
};
const thread = {
  replyCount: 1,
  lastReplyAt: '2026-11-16T10:01:00.000Z',
  recentReplierIds: [message.authorId],
};

describe('thread reply events (UL-245)', () => {
  it('are named under thread:reply', () => {
    expect([
      THREAD_REPLY_NEW_EVENT,
      THREAD_REPLY_UPDATED_EVENT,
      THREAD_REPLY_DELETED_EVENT,
    ]).toEqual(['thread:reply:new', 'thread:reply:updated', 'thread:reply:deleted']);
  });

  it('carries the reply and the root summary on a new reply', () => {
    expect(ThreadReplyNewEvent.parse({ reply, thread })).toEqual({ reply, thread });
  });

  it('rejects a new reply without its summary or its threadSeq', () => {
    expect(ThreadReplyNewEvent.safeParse({ reply }).success).toBe(false);
    expect(
      ThreadReplyNewEvent.safeParse({ reply: { ...reply, threadSeq: undefined }, thread }).success,
    ).toBe(false);
  });

  it('carries the full reply on an edit or a delete', () => {
    expect(ThreadReplyChangedEvent.parse({ reply })).toEqual({ reply });
    expect(ThreadReplyChangedEvent.safeParse({ reply: message }).success).toBe(false);
  });
});

describe('MessageUpdatedEvent', () => {
  it('is named message:updated', () => {
    expect(MESSAGE_UPDATED_EVENT).toBe('message:updated');
  });

  it('carries the full edited message, including the new version and editedAt', () => {
    const updated = {
      ...message,
      body: 'edited hello',
      version: 2,
      editedAt: '2026-11-16T12:00:00.000Z',
    };
    expect(MessageUpdatedEvent.parse({ message: updated })).toEqual({ message: updated });
  });

  it('rejects a message without its seq or clientMsgId', () => {
    for (const missing of [{ seq: undefined }, { clientMsgId: undefined }]) {
      expect(MessageUpdatedEvent.safeParse({ message: { ...message, ...missing } }).success).toBe(
        false,
      );
    }
  });
});

describe('MessageDeletedEvent', () => {
  it('is named message:deleted', () => {
    expect(MESSAGE_DELETED_EVENT).toBe('message:deleted');
  });

  it('carries the full tombstone without the original body', () => {
    const deleted = {
      ...message,
      body: '',
      version: 2,
      editedAt: null,
      deletedAt: '2026-11-16T13:00:00.000Z',
      deletedByModerator: false,
    };
    expect(MessageDeletedEvent.parse({ message: deleted })).toEqual({ message: deleted });
  });

  it('rejects a message without its seq or clientMsgId', () => {
    for (const missing of [{ seq: undefined }, { clientMsgId: undefined }]) {
      expect(MessageDeletedEvent.safeParse({ message: { ...message, ...missing } }).success).toBe(
        false,
      );
    }
  });
});

describe('socket handshake', () => {
  it('opens on /socket.io', () => {
    expect(SOCKET_PATH).toBe('/socket.io');
  });

  it('carries the access token as a non-empty string', () => {
    expect(SocketHandshakeAuth.parse({ token: 'jwt' })).toEqual({ token: 'jwt' });
    for (const auth of [{}, { token: '' }, { token: 42 }, null, 'jwt']) {
      expect(SocketHandshakeAuth.safeParse(auth).success).toBe(false);
    }
  });

  it('refuses with codes the error dictionary knows', () => {
    expect(SOCKET_CONNECT_ERROR_CODES).toEqual([
      'auth.unauthorized',
      'auth.email_not_verified',
      'service.unavailable',
    ]);
    for (const code of SOCKET_CONNECT_ERROR_CODES) {
      expect(ERROR_MESSAGES[code]).toBeTypeOf('string');
      expect(SocketConnectErrorData.parse({ code })).toEqual({ code });
    }
    expect(SocketConnectErrorData.safeParse({ code: 'channel.not_found' }).success).toBe(false);
    expect(SocketConnectErrorData.safeParse(undefined).success).toBe(false);
  });
});

describe('connection states', () => {
  it('are the five a client shows', () => {
    expect(CONNECTION_STATES).toEqual([
      'connecting',
      'connected',
      'syncing',
      'reconnecting',
      'offline',
    ]);
  });
});

describe('DirectMessagesChangedEvent', () => {
  const channelId = '0193b3a0-7c1e-7000-8000-000000000001';

  it('is named direct-messages:changed and names the workspace and the DM', () => {
    expect(DIRECT_MESSAGES_CHANGED_EVENT).toBe('direct-messages:changed');
    expect(DirectMessagesChangedEvent.parse({ workspaceSlug: 'team', channelId })).toEqual({
      workspaceSlug: 'team',
      channelId,
    });
    expect(
      DirectMessagesChangedEvent.safeParse({ workspaceSlug: 'Not A Slug', channelId }).success,
    ).toBe(false);
  });

  it('requires the DM id', () => {
    expect(DirectMessagesChangedEvent.safeParse({ workspaceSlug: 'team' }).success).toBe(false);
    expect(
      DirectMessagesChangedEvent.safeParse({ workspaceSlug: 'team', channelId: 'nope' }).success,
    ).toBe(false);
  });
});

describe('ChannelChangedEvent', () => {
  const channelId = '0193b3a0-7c1e-7000-8000-000000000001';

  it('is named channel:changed and names the workspace and the channel (UL-464)', () => {
    expect(CHANNEL_CHANGED_EVENT).toBe('channel:changed');
    expect(ChannelChangedEvent.parse({ workspaceSlug: 'team', channelId })).toEqual({
      workspaceSlug: 'team',
      channelId,
    });
    expect(ChannelChangedEvent.safeParse({ workspaceSlug: 'Not A Slug', channelId }).success).toBe(
      false,
    );
    expect(
      ChannelChangedEvent.safeParse({ workspaceSlug: 'team', channelId: 'nope' }).success,
    ).toBe(false);
  });
});

describe('ChannelUpdatedEvent', () => {
  const channelId = '0193b3a0-7c1e-7000-8000-000000000001';

  it('is named channel:updated and names the workspace and the channel (UL-465)', () => {
    expect(CHANNEL_UPDATED_EVENT).toBe('channel:updated');
    expect(ChannelUpdatedEvent.parse({ workspaceSlug: 'team', channelId })).toEqual({
      workspaceSlug: 'team',
      channelId,
    });
    expect(ChannelUpdatedEvent.safeParse({ workspaceSlug: 'Not A Slug', channelId }).success).toBe(
      false,
    );
    expect(
      ChannelUpdatedEvent.safeParse({ workspaceSlug: 'team', channelId: 'nope' }).success,
    ).toBe(false);
  });
});

describe('typing (UL-240)', () => {
  const channelId = '0193b3a0-7c1e-7000-8000-000000000001';
  const userId = '0193b3a0-7c1e-7000-8000-000000000002';

  it('is one event name in both directions', () => {
    expect(TYPING_EVENT).toBe('typing');
  });

  it('a request names only a channel', () => {
    expect(TypingRequest.parse({ channelId })).toEqual({ channelId });
    expect(TypingRequest.safeParse({ channelId: 'nope' }).success).toBe(false);
    expect(TypingRequest.safeParse({}).success).toBe(false);
    expect(TypingRequest.safeParse(null).success).toBe(false);
  });

  it('the relayed event names the channel and the typing user', () => {
    expect(TypingEvent.parse({ channelId, userId })).toEqual({ channelId, userId });
    expect(TypingEvent.safeParse({ channelId }).success).toBe(false);
    expect(TypingEvent.safeParse({ channelId, userId: 'nope' }).success).toBe(false);
  });

  it('a steady typist stays visible: the indicator outlives the send interval', () => {
    expect(TYPING_EXPIRES_AFTER_MS).toBeGreaterThan(TYPING_SEND_INTERVAL_MS);
  });
});

describe('FileReadyEvent', () => {
  const event = {
    channelId: '00000000-0000-7000-8000-000000000001',
    messageId: '00000000-0000-7000-8000-000000000003',
    fileId: '00000000-0000-7000-8000-00000000000f',
    status: 'READY',
    width: 900,
    height: 1600,
  };

  it('is file:ready with the attachment and its upright size', () => {
    expect(FILE_READY_EVENT).toBe('file:ready');
    expect(FileReadyEvent.parse(event)).toEqual(event);
  });

  it('carries a rejection without a size', () => {
    const rejected = {
      channelId: event.channelId,
      messageId: event.messageId,
      fileId: event.fileId,
      status: 'REJECTED',
    };
    expect(FileReadyEvent.parse(rejected)).toEqual(rejected);
    expect(FileReadyEvent.safeParse({ ...rejected, status: 'PENDING' }).success).toBe(false);
  });

  it.each([
    ['no message', { messageId: undefined }],
    ['a zero width', { width: 0 }],
    ['a fractional height', { height: 1.5 }],
    ['READY without a size', { width: undefined }],
    ['a malformed file id', { fileId: 'nope' }],
  ])('refuses %s', (_label, change) => {
    expect(FileReadyEvent.safeParse({ ...event, ...change }).success).toBe(false);
  });
});

describe('ProjectAddedEvent', () => {
  it('is named project:added and names the workspace and project key (UL-570)', () => {
    expect(PROJECT_ADDED_EVENT).toBe('project:added');
    expect(ProjectAddedEvent.parse({ workspaceSlug: 'team', projectKey: 'WEB' })).toEqual({
      workspaceSlug: 'team',
      projectKey: 'WEB',
    });
    expect(
      ProjectAddedEvent.safeParse({ workspaceSlug: 'Not A Slug', projectKey: 'WEB' }).success,
    ).toBe(false);
    expect(ProjectAddedEvent.safeParse({ workspaceSlug: 'team', projectKey: 'web' }).success).toBe(
      false,
    );
    expect(ProjectAddedEvent.safeParse({ workspaceSlug: 'team' }).success).toBe(false);
  });

  it('may say when the membership began; an older server does not (UL-772)', () => {
    const event = {
      workspaceSlug: 'team',
      projectKey: 'WEB',
      addedAt: '2026-12-21T10:00:00.000Z',
    };
    expect(ProjectAddedEvent.parse(event)).toEqual(event);
    expect(ProjectAddedEvent.safeParse({ ...event, addedAt: 'yesterday' }).success).toBe(false);
  });
});

describe('ProjectRemovedEvent', () => {
  it('is named project:removed and names the workspace and project key (UL-571)', () => {
    expect(PROJECT_REMOVED_EVENT).toBe('project:removed');
    expect(ProjectRemovedEvent.parse({ workspaceSlug: 'team', projectKey: 'WEB' })).toEqual({
      workspaceSlug: 'team',
      projectKey: 'WEB',
    });
    expect(
      ProjectRemovedEvent.safeParse({ workspaceSlug: 'Not A Slug', projectKey: 'WEB' }).success,
    ).toBe(false);
    expect(
      ProjectRemovedEvent.safeParse({ workspaceSlug: 'team', projectKey: 'web' }).success,
    ).toBe(false);
    expect(ProjectRemovedEvent.safeParse({ workspaceSlug: 'team' }).success).toBe(false);
  });

  it('may say when the membership ended; an older server does not (UL-772)', () => {
    const event = {
      workspaceSlug: 'team',
      projectKey: 'WEB',
      removedAt: '2026-12-21T10:00:00.000Z',
    };
    expect(ProjectRemovedEvent.parse(event)).toEqual(event);
    expect(ProjectRemovedEvent.safeParse({ ...event, removedAt: 'yesterday' }).success).toBe(false);
  });
});

describe('ProjectChangedEvent', () => {
  it('is named project:changed and names the workspace and project key (UL-572)', () => {
    expect(PROJECT_CHANGED_EVENT).toBe('project:changed');
    expect(ProjectChangedEvent.parse({ workspaceSlug: 'team', projectKey: 'WEB' })).toEqual({
      workspaceSlug: 'team',
      projectKey: 'WEB',
    });
    expect(
      ProjectChangedEvent.safeParse({ workspaceSlug: 'Not A Slug', projectKey: 'WEB' }).success,
    ).toBe(false);
    expect(
      ProjectChangedEvent.safeParse({ workspaceSlug: 'team', projectKey: 'web' }).success,
    ).toBe(false);
    expect(ProjectChangedEvent.safeParse({ workspaceSlug: 'team' }).success).toBe(false);
  });
});

describe('WorkspaceChangedEvent (UL-877)', () => {
  const event = { workspaceSlug: 'team', kind: 'role', at: '2026-12-23T10:00:00.000Z' };

  it('is named workspace:changed and says what changed and when', () => {
    expect(WORKSPACE_CHANGED_EVENT).toBe('workspace:changed');
    expect(WorkspaceChangedEvent.parse(event)).toEqual(event);
    expect(WorkspaceChangedEvent.parse({ ...event, kind: 'removed' }).kind).toBe('removed');
  });

  it.each([{ workspaceSlug: 'Not A Slug' }, { kind: 'name' }, { at: 'yesterday' }])(
    'rejects %o',
    (field) => {
      expect(WorkspaceChangedEvent.safeParse({ ...event, ...field }).success).toBe(false);
    },
  );
});

describe('TaskMovedEvent (UL-299)', () => {
  const event = {
    workspaceSlug: 'team',
    projectKey: 'WEB',
    taskId: '019a8f00-0000-7000-8000-000000000001',
    taskKey: 'WEB-1',
    columnId: '019a8f00-0000-7000-8000-000000000002',
    position: 'a0V',
    version: 4,
  };

  it('is named task:moved and says where the card stands, without its content', () => {
    expect(TASK_MOVED_EVENT).toBe('task:moved');
    expect(TaskMovedEvent.parse({ ...event, title: 'Secret' })).toEqual(event);
  });

  it.each([
    { version: 0 },
    { version: undefined },
    { position: '' },
    { columnId: 'done' },
    { taskId: 'WEB-1' },
    { taskKey: 'web-1' },
    { projectKey: 'web' },
  ])('refuses %j', (change) => {
    expect(TaskMovedEvent.safeParse({ ...event, ...change }).success).toBe(false);
  });
});

describe('TaskPullRequestsChangedEvent (UL-333)', () => {
  const event = { workspaceSlug: 'team', projectKey: 'WEB', taskKeys: ['WEB-1', 'WEB-2'] };

  it('is named task:pull-requests:changed and carries nothing of the pull requests', () => {
    expect(TASK_PULL_REQUESTS_CHANGED_EVENT).toBe('task:pull-requests:changed');
    const more = { ...event, title: 'Secret', number: 12, repository: 'acme/secret' };
    expect(TaskPullRequestsChangedEvent.parse(more)).toEqual(event);
  });

  it('names every task of the project with null, and only so', () => {
    const all = { ...event, taskKeys: null };
    expect(TaskPullRequestsChangedEvent.parse(all)).toEqual(all);
    for (const taskKeys of [undefined, [], ['web-1']]) {
      expect(TaskPullRequestsChangedEvent.safeParse({ ...event, taskKeys }).success).toBe(false);
    }
  });
});

describe('BoardColumnsChangedEvent (UL-299)', () => {
  it('is named board:columns:changed and names the workspace and the project', () => {
    expect(BOARD_COLUMNS_CHANGED_EVENT).toBe('board:columns:changed');
    const event = { workspaceSlug: 'team', projectKey: 'WEB' };
    expect(BoardColumnsChangedEvent.parse(event)).toEqual(event);
    expect(BoardColumnsChangedEvent.safeParse({ workspaceSlug: 'team' }).success).toBe(false);
  });
});

describe('SERVER_TO_CLIENT_EVENT_SCHEMAS', () => {
  it('has a schema for every server → client event and nothing else', () => {
    expect(Object.keys(SERVER_TO_CLIENT_EVENT_SCHEMAS).sort()).toEqual(
      [
        MESSAGE_NEW_EVENT,
        MESSAGE_UPDATED_EVENT,
        MESSAGE_DELETED_EVENT,
        'channel:removed',
        DIRECT_MESSAGES_CHANGED_EVENT,
        CHANNEL_CHANGED_EVENT,
        CHANNEL_UPDATED_EVENT,
        FILE_READY_EVENT,
        'thread:reply:new',
        'thread:reply:updated',
        'thread:reply:deleted',
        'pin:added',
        'pin:removed',
        READ_UPDATED_EVENT,
        'mention:new',
        'task:created',
        'task:updated',
        'task:moved',
        'task:pull-requests:changed',
        'board:columns:changed',
        'account:impersonation',
        TYPING_EVENT,
        'presence:changed',
        'scheduled-messages:changed',
        'reaction:changed',
        PROJECT_ADDED_EVENT,
        PROJECT_CHANGED_EVENT,
        PROJECT_REMOVED_EVENT,
        WORKSPACE_CHANGED_EVENT,
        'ai:status',
        'ai:delta',
        'standup:summary',
        'notification:new',
        'notification:read',
      ].sort(),
    );
  });

  it('parses an event with its own schema', () => {
    const event = {
      workspaceSlug: 'acme',
      channelId: '00000000-0000-7000-8000-000000000001',
    };
    expect(SERVER_TO_CLIENT_EVENT_SCHEMAS[CHANNEL_UPDATED_EVENT].parse(event)).toEqual(event);
    expect(SERVER_TO_CLIENT_EVENT_SCHEMAS[CHANNEL_UPDATED_EVENT].safeParse({}).success).toBe(false);
  });
});

describe('ReadUpdatedEvent', () => {
  const channelId = '0193b3a0-7c1e-7000-8000-000000000001';

  it('is named read:updated and carries the stored pointer (UL-230)', () => {
    expect(READ_UPDATED_EVENT).toBe('read:updated');
    expect(
      ReadUpdatedEvent.parse({ channelId, lastReadSeq: '50', unreadCount: 2, mentionCount: 1 }),
    ).toEqual({
      channelId,
      lastReadSeq: '50',
      unreadCount: 2,
      mentionCount: 1,
    });
    expect(
      ReadUpdatedEvent.safeParse({ channelId, lastReadSeq: 50, mentionCount: 0 }).success,
    ).toBe(false);
    expect(
      ReadUpdatedEvent.safeParse({ channelId: 'nope', lastReadSeq: '1', mentionCount: 0 }).success,
    ).toBe(false);
    // UL-236/787: the counts left above the pointer ride along; an older api may still omit them.
    expect(ReadUpdatedEvent.safeParse({ channelId, lastReadSeq: '50' }).success).toBe(true);
    expect(
      ReadUpdatedEvent.safeParse({ channelId, lastReadSeq: '50', unreadCount: -1 }).success,
    ).toBe(false);
    expect(
      ReadUpdatedEvent.safeParse({ channelId, lastReadSeq: '50', mentionCount: -1 }).success,
    ).toBe(false);
  });
});

const notification = {
  id: '00000000-0000-7000-8000-000000000010',
  type: 'mention',
  entityType: 'MESSAGE',
  entityId: '00000000-0000-7000-8000-000000000020',
  payload: {},
  groupKey: null,
  createdAt: '2026-12-21T10:00:00.000Z',
  readAt: null,
  actor: null,
  message: null,
  task: null,
  pullRequest: null,
};

describe('NotificationNewEvent', () => {
  it('is named notification:new', () => {
    expect(NOTIFICATION_NEW_EVENT).toBe('notification:new');
  });

  it('takes an event of a worker that does not know `task` yet as one about no task (UL-345)', () => {
    const { task, ...old } = notification;
    expect(task).toBeNull();
    expect(NotificationNewEvent.parse({ notification: old })).toEqual({ notification });
  });

  it('carries the full notification', () => {
    const event = { notification };

    expect(NotificationNewEvent.parse(event)).toEqual(event);
  });

  it('rejects a missing or invalid notification', () => {
    expect(NotificationNewEvent.safeParse({}).success).toBe(false);
    expect(
      NotificationNewEvent.safeParse({
        notification: { ...notification, id: 'not-a-uuid' },
      }).success,
    ).toBe(false);
  });
});

describe('NotificationReadEvent', () => {
  const readAt = '2026-12-21T10:00:00.000Z';

  it('is named notification:read (UL-343)', () => {
    expect(NOTIFICATION_READ_EVENT).toBe('notification:read');
  });

  it('carries either one id with its read mark or the read-all cutoff', () => {
    const one = { id: notification.id, readAt };
    const all = { all: true, upTo: readAt };

    expect(NotificationReadEvent.parse(one)).toEqual(one);
    expect(NotificationReadEvent.parse(all)).toEqual(all);
  });

  it('rejects an incomplete or mistyped payload', () => {
    for (const broken of [
      {},
      { id: notification.id },
      { id: 'not-a-uuid', readAt },
      { id: notification.id, readAt: 'tomorrow' },
      { all: true },
      { all: false, upTo: readAt },
      { upTo: readAt },
    ]) {
      expect(NotificationReadEvent.safeParse(broken).success).toBe(false);
    }
  });
});
