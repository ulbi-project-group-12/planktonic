import {
  type BoardColumn,
  type BoardResponse,
  type AuthSession,
  ChannelMessageParams,
  MessageReactionParams,
  EMAIL_LINK_TTL_MINUTES,
  EmailLinkRequestSchema,
  EmailLinkVerifyRequestSchema,
  CreateChannelInviteRequestSchema,
  CreateChannelRequestSchema,
  CreateGroupConversationRequestSchema,
  CreateInviteRequestSchema,
  CreateMessageBody,
  CreateScheduledMessageBody,
  type MessageResponse,
  type ScheduledMessageResponse,
  UpdateScheduledMessageBody,
  MarkChannelReadParams,
  MarkChannelReadRequestSchema,
  aroundSplit,
  GetMessagesQuery,
  CreateWorkspaceRequestSchema,
  CreateProjectRequestSchema,
  CreateTaskRequestSchema,
  MoveTaskRequestSchema,
  type InviteRole,
  type DirectMessagePeer,
  OpenDirectMessageRequestSchema,
  ProjectKeyParamsSchema,
  ChangeWorkspaceMemberRoleRequestSchema,
  TaskKeyParamsSchema,
  type TaskLinkedMessage,
  TaskMentionsQuerySchema,
  type TaskResponse,
  type TaskStatus,
  UpdateChannelMemberRoleRequestSchema,
  UpdateChannelRequestSchema,
  UpdateMeRequestSchema,
  SetDndRequestSchema,
  SetNotificationLevelRequestSchema,
  type NotificationLevel,
  WorkHoursRequestSchema,
  type WorkHours,
  DND_MORNING_HOUR,
  UpdateProjectRequestSchema,
  UpdateTaskRequestSchema,
  UpdateMessageBody,
  AttachTaskFileRequestSchema,
  TaskFileParamsSchema,
  type TaskFile,
  toValidationIssue,
  type ValidationErrorResponse,
  type WorkspaceMember,
} from '@app/contracts';
import { TZDate } from '@date-fns/tz';
import { HttpResponse, http } from 'msw';
import { z } from 'zod';
import { createAdminHandlers, type MockAdminOptions } from './admin';
import {
  getAuthLoginMockHandler,
  getAuthMeMockHandler,
  getAuthRegisterMockHandler,
  getHealthLiveMockHandler,
  getHealthReadyMockHandler,
} from '../api/generated/api.msw';
import { uuidv7 } from '../lib/uuidv7';

/** The api's validation 400 (`app.setup.ts`): issue codes from the contracts (UL-452). */
function validationFailed(issues: readonly z.core.$ZodIssue[]) {
  const body: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: 'Validation failed',
    issues: issues.map((issue) => toValidationIssue(issue)),
  };
  return HttpResponse.json(body, { status: 400 });
}

interface MockWorkspace {
  id: string;
  name: string;
  slug: string;
}

/**
 * Email verification requests and responses live here until UL-158 lands the real contract and
 * the OpenAPI schema gains the endpoints — then Orval regenerates the handlers and this block
 * goes. UL-224 builds the screens against it, so the schema stays in the mock, not in components.
 */
const VerifyEmailRequest = z.object({
  token: z.string().min(1),
});

const RESEND_AFTER_SECONDS = 60;

/**
 * POST /api/auth/verify-email + POST /api/auth/verify-email/resend over in-memory state (per
 * handler set). Fixed tokens give every outcome deterministically: 'valid' confirms once, then
 * the consumed set reads as already used — that is what the second open of the same link gets;
 * 'used' is consumed up front, 'expired' and any other token are a dead link. Resends are limited
 * per session key (the bearer token, 'anonymous' without one): the first call sends the letter
 * and reports the pause, a call inside the pause answers 429 with the remaining seconds.
 */
function createEmailVerificationHandlers() {
  const consumedTokens = new Set<string>();
  const lastResendAt = new Map<string, number>();

  return [
    http.post('*/api/auth/verify-email', async ({ request }) => {
      const parsed = VerifyEmailRequest.safeParse(await request.json(), { reportInput: true });
      if (!parsed.success) {
        return validationFailed(parsed.error.issues);
      }
      const { token } = parsed.data;
      if (consumedTokens.has(token) || token === 'used') {
        return HttpResponse.json(
          {
            statusCode: 409,
            code: 'request.conflict',
            message: 'Email verification link has already been used',
            error: 'Conflict',
          },
          { status: 409 },
        );
      }
      if (token !== 'valid') {
        // 'expired' and any token the api would not recognise: the link is dead either way.
        return HttpResponse.json(
          {
            statusCode: 410,
            code: 'resource.gone',
            message: 'Email verification link has expired or is invalid',
            error: 'Gone',
          },
          { status: 410 },
        );
      }
      consumedTokens.add(token);
      return HttpResponse.json({ status: 'confirmed' });
    }),
    http.post('*/api/auth/verify-email/resend', ({ request }) => {
      const key = request.headers.get('authorization') ?? 'anonymous';
      const lastSent = lastResendAt.get(key);
      const now = Date.now();
      if (lastSent !== undefined && now - lastSent < RESEND_AFTER_SECONDS * 1000) {
        const retryAfterSeconds = Math.ceil(
          (RESEND_AFTER_SECONDS * 1000 - (now - lastSent)) / 1000,
        );
        return HttpResponse.json(
          {
            statusCode: 429,
            code: 'auth.too_many_email_verification_requests',
            message: 'Too many confirmation letters requested',
            error: 'Too Many Requests',
            retryAfterSeconds,
          },
          { status: 429 },
        );
      }
      lastResendAt.set(key, now);
      return HttpResponse.json({ resendAfterSeconds: RESEND_AFTER_SECONDS }, { status: 202 });
    }),
  ];
}

const currentUser = {
  id: '019a8f00-0000-7000-8000-000000000004',
  name: 'Ada',
  email: 'ada@example.com',
  tz: 'Europe/Berlin',
  // No saved language (an account from before UL-451), so stories and tests keep the language
  // they render in; a PATCH saves one.
  locale: null as 'en' | 'ru' | null,
  // The default mock user confirmed the address (UL-158): screens behind the gate assume it.
  emailVerified: true,
};

/** Workspace routes share an in-memory list per handler set. */

interface MockInvite {
  id: string;
  token: string;
  workspaceSlug: string;
  role: InviteRole;
  used: boolean;
  revoked: boolean;
  createdAt: string;
  expiresAt: string;
  createdBy: { id: string; name: string };
}

function unavailableMockInvite(invite: MockInvite | undefined) {
  if (!invite) {
    return HttpResponse.json(
      {
        statusCode: 404,
        code: 'invite.not_found',
        message: 'Invite not found',
        error: 'Not Found',
      },
      { status: 404 },
    );
  }
  const code = invite.used
    ? 'invite.consumed'
    : invite.revoked
      ? 'invite.revoked'
      : 'invite.expired';
  return HttpResponse.json(
    { statusCode: 410, code, message: 'Invite is no longer valid', error: 'Gone' },
    { status: 410 },
  );
}

/** The token from the body of the invite preview or accept call; '' when there is none. */
async function mockInviteToken(request: Request): Promise<string> {
  const body: unknown = await request.json().catch(() => null);
  const token =
    typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : '';
  return typeof token === 'string' ? token : '';
}

function mockInviteIsActive(invite: MockInvite): boolean {
  return !invite.used && !invite.revoked && Date.parse(invite.expiresAt) > Date.now();
}

/**
 * MSW handlers run in the page context, so plain in-memory maps reset on every full page
 * load. The invite flow crosses a navigation — the link is opened in a new page — so both
 * maps are persisted to localStorage where it exists (browser dev and jsdom tests).
 */
const WORKSPACES_KEY = 'api-mocks.workspaces';
const INVITES_KEY = 'api-mocks.invites';
const PROJECTS_KEY = 'api-mocks.projects';
const TASKS_KEY = 'api-mocks.tasks';
const CHANNELS_KEY = 'api-mocks.channels';
const MESSAGES_KEY = 'api-mocks.messages';
const PINS_KEY = 'api-mocks.pins';
const MEMBERS_KEY = 'api-mocks.members';
const CHANNEL_ROSTERS_KEY = 'api-mocks.channel-rosters';
const CHANNEL_INVITES_KEY = 'api-mocks.channel-invites';

function loadMap<V>(key: string, fallback = new Map<string, V>()): Map<string, V> {
  if (typeof localStorage === 'undefined') return fallback;
  try {
    return new Map(JSON.parse(localStorage.getItem(key) ?? '[]') as [string, V][]);
  } catch {
    return fallback;
  }
}

/** Whether `map` reached localStorage; when not, the in-memory map still serves this page. */
function saveMap<V>(key: string, map: Map<string, V>): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    localStorage.setItem(key, JSON.stringify([...map.entries()]));
    return true;
  } catch {
    // Storage full or blocked.
    return false;
  }
}

/** The signed-in user's role in the stored roster: OWNER until they transfer the workspace. */
function mockViewerRole(slug: string): WorkspaceMember['role'] {
  const roster = loadMap<WorkspaceMember[]>(MEMBERS_KEY).get(slug);
  return roster?.find(({ userId }) => userId === currentUser.id)?.role ?? 'OWNER';
}

function createWorkspaceHandlers(workspaces: Map<string, MockWorkspace>) {
  const invites = loadMap<MockInvite>(INVITES_KEY);

  return [
    http.get('*/api/workspaces', () => HttpResponse.json([...workspaces.values()])),
    http.get<{ slug: string }>('*/api/workspaces/:slug', ({ params, request }) => {
      const workspace = workspaces.get(params.slug);
      if (workspace)
        return HttpResponse.json({
          ...workspace,
          role: isMember(request) ? 'MEMBER' : mockViewerRole(params.slug),
          canCreateProject: !isMember(request),
          aiEnabled: true,
        });
      return HttpResponse.json(
        {
          statusCode: 404,
          code: 'workspace.not_found',
          message: 'Workspace not found',
          error: 'Not Found',
        },
        { status: 404 },
      );
    }),
    http.post('*/api/workspaces', async ({ request }) => {
      const parsed = CreateWorkspaceRequestSchema.safeParse(await request.json(), {
        reportInput: true,
      });
      if (!parsed.success) {
        return validationFailed(parsed.error.issues);
      }
      const { name, slug } = parsed.data;
      if (workspaces.has(slug)) {
        // Same shape as the registration conflict (register.service.ts): issues carry the field.
        return HttpResponse.json(
          {
            statusCode: 409,
            code: 'workspace.slug_taken',
            message: `Workspace slug "${slug}" is already taken`,
            error: 'Conflict',
            issues: [
              { path: 'slug', code: 'workspace.slug_taken', message: 'This slug is already taken' },
            ],
          },
          { status: 409 },
        );
      }
      const workspace: MockWorkspace = { id: crypto.randomUUID(), name, slug };
      workspaces.set(slug, workspace);
      saveMap(WORKSPACES_KEY, workspaces);
      return HttpResponse.json(workspace, { status: 201 });
    }),
    http.post('*/api/workspaces/:slug/invites', async ({ request, params }) => {
      const parsed = CreateInviteRequestSchema.safeParse(await request.json(), {
        reportInput: true,
      });
      if (!parsed.success) {
        return HttpResponse.json(
          {
            statusCode: 400,
            code: 'validation.failed',
            message: 'Validation failed',
            error: 'Bad Request',
          },
          { status: 400 },
        );
      }
      const token = Math.random().toString(36).slice(2, 8);
      const createdAt = new Date();
      invites.set(token, {
        id: crypto.randomUUID(),
        token,
        workspaceSlug: String(params.slug),
        role: parsed.data.role,
        used: false,
        revoked: false,
        createdAt: createdAt.toISOString(),
        expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000).toISOString(),
        createdBy: { id: currentUser.id, name: currentUser.name },
      });
      saveMap(INVITES_KEY, invites);
      return HttpResponse.json({ token, role: parsed.data.role }, { status: 201 });
    }),
    http.get('*/api/workspaces/:slug/invites', ({ params, request }) => {
      const workspace = workspaces.get(String(params.slug));
      if (!workspace) {
        return HttpResponse.json(
          {
            statusCode: 404,
            code: 'workspace.not_found',
            message: 'Workspace not found',
            error: 'Not Found',
          },
          { status: 404 },
        );
      }
      if (isMember(request)) {
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'invite.list_forbidden',
            message: 'Invitation list forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        );
      }
      return HttpResponse.json(
        [...invites.values()]
          .filter((invite) => invite.workspaceSlug === params.slug && mockInviteIsActive(invite))
          .map(({ id, role, createdAt, expiresAt, createdBy }) => ({
            id,
            role,
            createdAt,
            expiresAt,
            createdBy,
          })),
      );
    }),
    http.post('*/api/invites/:inviteId/revoke', ({ params, request }) => {
      const invite = [...invites.values()].find(({ id }) => id === params.inviteId);
      if (!invite) {
        return HttpResponse.json(
          {
            statusCode: 404,
            code: 'invite.not_found',
            message: 'Invite not found',
            error: 'Not Found',
          },
          { status: 404 },
        );
      }
      if (isMember(request)) {
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'invite.revoke_forbidden',
            message: 'Invitation revocation forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        );
      }
      invite.revoked = true;
      saveMap(INVITES_KEY, invites);
      return new HttpResponse(null, { status: 204 });
    }),
    // UL-477: the token travels in the body, as with the real api.
    http.post('*/api/invites/preview', async ({ request }) => {
      const invite = invites.get(await mockInviteToken(request));
      if (!invite || !mockInviteIsActive(invite)) return unavailableMockInvite(invite);
      return HttpResponse.json({
        workspaceName: workspaces.get(invite.workspaceSlug)?.name ?? invite.workspaceSlug,
        workspaceSlug: invite.workspaceSlug,
        role: invite.role,
      });
    }),
    http.post('*/api/invites/accept', async ({ request }) => {
      const invite = invites.get(await mockInviteToken(request));
      if (!invite || !mockInviteIsActive(invite)) return unavailableMockInvite(invite);
      invite.used = true;
      saveMap(INVITES_KEY, invites);
      return HttpResponse.json({ workspaceSlug: invite.workspaceSlug, outcome: 'joined' });
    }),
  ];
}

interface MockProject {
  id: string;
  workspaceSlug: string;
  name: string;
  key: string;
  description: string;
}

/**
 * Project mocks mirror the UL-146 contract: the list is a bare Project[] array and the
 * "may the caller create?" flag is `canCreateProject` on the workspace details response,
 * not on this list. The mock decides the role by session: requests bearing
 * `Bearer msw-member-token` act as a workspace MEMBER (like the resend cooldown keys),
 * everything else as OWNER — a real per-workspace membership check is the api's job.
 * `description` follows the contract: a trimmed string, absent → ''.
 */
const MEMBER_BEARER = 'Bearer msw-member-token';

function isMember(request: Request): boolean {
  return request.headers.get('authorization') === MEMBER_BEARER;
}

const workspaceNotFound = () =>
  HttpResponse.json(
    {
      statusCode: 404,
      code: 'workspace.not_found',
      message: 'Workspace not found',
      error: 'Not Found',
    },
    { status: 404 },
  );

/** The public project shape — MockProject's internal workspaceSlug never leaves the mock. */
function toProjectResponse(project: MockProject) {
  return {
    id: project.id,
    name: project.name,
    key: project.key,
    description: project.description,
    // The mock has no project-membership model: every caller answers "yes" here, so both
    // roles exercise the "+" affordance. A test that needs "no" overrides the handler.
    canCreateChannel: true,
  };
}

// The api's list order (Project_list): by name, case-insensitively, Cyrillic before Latin,
// then by key. `sensitivity: 'accent'` ignores case but keeps "е" and "ё" apart.
const projectNameCollator = new Intl.Collator('ru', { sensitivity: 'accent' });

function byNameThenKey(a: MockProject, b: MockProject): number {
  return (
    projectNameCollator.compare(a.name, b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

function createProjectHandlers(
  workspaces: Map<string, MockWorkspace>,
  projects: Map<string, MockProject>,
) {
  const projectId = (slug: string, key: string) => `${slug}#${key}`;

  return [
    http.get<{ slug: string }>('*/api/workspaces/:slug/projects', ({ params }) => {
      const workspace = workspaces.get(params.slug);
      if (!workspace) return workspaceNotFound();
      const items = [...projects.values()]
        .filter((project) => project.workspaceSlug === params.slug)
        .sort(byNameThenKey)
        .map(toProjectResponse);
      return HttpResponse.json(items);
    }),
    http.post<{ slug: string }>('*/api/workspaces/:slug/projects', async ({ params, request }) => {
      const parsed = CreateProjectRequestSchema.safeParse(await request.json(), {
        reportInput: true,
      });
      if (!parsed.success) {
        return validationFailed(parsed.error.issues);
      }
      const workspace = workspaces.get(params.slug);
      if (!workspace) return workspaceNotFound();
      if (isMember(request)) {
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'project.create_forbidden',
            message: 'You cannot create projects in this workspace',
            error: 'Forbidden',
          },
          { status: 403 },
        );
      }
      const { name, key } = parsed.data;
      if (projects.has(projectId(params.slug, key))) {
        // Same shape as the workspace-slug conflict: issues carry the field.
        return HttpResponse.json(
          {
            statusCode: 409,
            code: 'project.key_taken',
            message: `Project key "${key}" is already taken`,
            error: 'Conflict',
            issues: [
              { path: 'key', code: 'project.key_taken', message: 'This key is already taken' },
            ],
          },
          { status: 409 },
        );
      }
      const project: MockProject = {
        id: uuidv7(),
        workspaceSlug: params.slug,
        name,
        key,
        description: parsed.data.description,
      };
      projects.set(projectId(params.slug, key), project);
      saveMap(PROJECTS_KEY, projects);
      return HttpResponse.json(toProjectResponse(project), { status: 201 });
    }),
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key',
      ({ params, request }) => {
        const workspace = workspaces.get(params.slug);
        if (!workspace) return workspaceNotFound();
        const project = projects.get(projectId(params.slug, params.key));
        if (!project) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'project.not_found',
              message: 'Project not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        return HttpResponse.json({
          ...toProjectResponse(project),
          canEditProject: !isMember(request),
          memberRole: isMember(request) ? 'MEMBER' : 'ADMIN',
          canManageMembers: !isMember(request),
          canReadTasks: true,
          canLeaveProject: true,
        });
      },
    ),
    http.patch<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key',
      async ({ params, request }) => {
        const parsed = UpdateProjectRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        const id = projectId(params.slug, params.key);
        const project = projects.get(id);
        if (!workspaces.has(params.slug) || !project) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'project.not_found',
              message: 'Project not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        if (isMember(request)) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'project.update_forbidden',
              message: 'Project update forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        const { expected, ...texts } = parsed.data;
        const updated = { ...project, ...texts };
        const isConflict = (['name', 'description'] as const).some(
          (text) =>
            updated[text] !== project[text] && expected?.[text]?.includes(project[text]) === false,
        );
        if (isConflict) {
          return HttpResponse.json(
            {
              statusCode: 409,
              code: 'project.version_conflict',
              message: 'The project has been changed by someone else',
              error: 'Conflict',
              project: toProjectResponse(project),
            },
            { status: 409 },
          );
        }
        projects.set(id, updated);
        saveMap(PROJECTS_KEY, projects);
        return HttpResponse.json(toProjectResponse(updated));
      },
    ),
  ];
}

// `priority` and `dueAt` are optional: tasks persisted in localStorage before UL-279 lack them.
// So is `blockedReason`, before UL-304.
type MockTask = Omit<TaskResponse, 'priority' | 'dueAt' | 'blockedReason'> &
  Partial<Pick<TaskResponse, 'priority' | 'dueAt' | 'blockedReason'>> & {
    workspaceSlug: string;
    projectKey: string;
    /** The place in the column once a move has set it; until then the number orders. */
    rank?: number;
  };

const byBoardOrder = (a: MockTask, b: MockTask) => (a.rank ?? a.number) - (b.rank ?? b.number);

/** The base board of every mock project (UL-280), in board order, like the api's base columns. */
const MOCK_BASE_COLUMNS: readonly { category: TaskStatus; name: string }[] = [
  { category: 'TODO', name: 'To do' },
  { category: 'IN_PROGRESS', name: 'In progress' },
  { category: 'REVIEW', name: 'Review' },
  { category: 'DONE', name: 'Done' },
];

/**
 * A stable uuid-shaped id of a mock column: derived from the project and the category, so a
 * task persisted in localStorage keeps pointing at the same column after a page reload.
 */
function mockColumnId(projectStoreId: string, category: TaskStatus): string {
  let hash = 0x811c9dc5;
  const hex: string[] = [];
  for (let round = 0; hex.join('').length < 32; round += 1) {
    for (const char of `${projectStoreId}#${category}#${String(round)}`) {
      hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
    }
    hex.push(hash.toString(16).padStart(8, '0'));
  }
  const digits = hex.join('').slice(0, 32).split('');
  digits[12] = '7';
  digits[16] = '8';
  const id = digits.join('');
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

/** The base column of a category: every mock project has exactly one per category. */
function mockColumn(projectStoreId: string, category: TaskStatus): BoardColumn {
  const name = MOCK_BASE_COLUMNS.find((column) => column.category === category)?.name ?? category;
  return { id: mockColumnId(projectStoreId, category), name, category };
}

function mockColumns(projectStoreId: string): BoardColumn[] {
  return MOCK_BASE_COLUMNS.map(({ category, name }) => ({
    id: mockColumnId(projectStoreId, category),
    name,
    category,
  }));
}

/**
 * Stateful project tasks (UL-461): POST allocates the project-local number (`WEB-1`, `WEB-2`,
 * ...) and PATCH updates title/description under the task's optimistic version, answering the
 * exact 409 contract with the current task when the client's version is stale. A patch whose
 * normalized values equal the stored ones is a no-op: the version does not move, like the api.
 * The map follows the message-mock persistence pattern (`api-mocks.tasks` in localStorage), so
 * a browser page reload keeps the board. Permission modelling is intentionally not expanded:
 * like the project mocks, every caller may write once the workspace/project exists — a test
 * that needs a 403 overrides the handler. `sourceMessageId` is accepted but never resolved:
 * the UL-283 source block is outside this mock slice, so detail responses always carry
 * `sourceMessage: null` and a test that needs a real block overrides the handler, as the
 * existing task-card tests already do.
 */
function createTaskHandlers(
  workspaces: Map<string, MockWorkspace>,
  projects: Map<string, MockProject>,
  user: typeof currentUser,
) {
  const tasksByProject = loadMap<MockTask[]>(TASKS_KEY);
  const saveTasks = () => {
    saveMap(TASKS_KEY, tasksByProject);
  };
  const storeId = (slug: string, key: string) => `${slug}#${key}`;
  // The api answers `project.not_found` for a missing workspace too: an invisible project is
  // "not found" (ADR-0002 §0), so neither route reveals that the workspace exists.
  const findProject = (slug: string, key: string) =>
    workspaces.has(slug) ? projects.get(storeId(slug, key)) : undefined;
  const projectNotFound = () =>
    HttpResponse.json(
      {
        statusCode: 404,
        code: 'project.not_found',
        message: 'Project not found',
        error: 'Not Found',
      },
      { status: 404 },
    );
  const taskNotFound = () =>
    HttpResponse.json(
      {
        statusCode: 404,
        code: 'task.not_found',
        message: 'Task not found',
        error: 'Not Found',
      },
      { status: 404 },
    );

  /**
   * The public shape — the mock's internal workspaceSlug/projectKey never leave the mock. The
   * author's name resolves from the live profile on every read, like the api's `author` relation:
   * a rename after the POST shows up in later GETs. Other authors keep their stored name.
   */
  // A task persisted before UL-280 has no column yet: its status category picks the base one.
  const columnOf = (task: MockTask): BoardColumn =>
    (task as Partial<MockTask>).column ??
    mockColumn(storeId(task.workspaceSlug, task.projectKey), task.status);
  const toTaskResponse = (task: MockTask): TaskResponse => ({
    id: task.id,
    key: task.key,
    number: task.number,
    title: task.title,
    description: task.description,
    status: columnOf(task).category,
    column: columnOf(task),
    author: task.author.id === user.id ? { id: user.id, name: user.name } : task.author,
    // UL-278: the mock project has one member — the current user — so that is the only person a
    // task can be assigned to; the name resolves live like the author's. Tasks stored before the
    // field existed have none.
    assignee: task.assignee ? { id: user.id, name: user.name } : null,
    version: task.version,
    createdAt: task.createdAt,
    // Tasks persisted before UL-279 have neither field: they read as the api's defaults.
    priority: task.priority ?? 'MEDIUM',
    dueAt: task.dueAt ?? null,
    blockedReason: task.blockedReason ?? null,
  });
  // The detail representation (GET one, PATCH answers, the 409's task) resolves the source
  // block per requesting user; the mock links no messages, so it is always null there.
  const toDetailedTaskResponse = (task: MockTask): TaskResponse => ({
    ...toTaskResponse(task),
    sourceMessage: null,
    files: task.files ?? [],
  });
  /**
   * The project-local number part of a composite task key under this route's project, like the
   * api's `taskNumberForProject`: a well-formed key of another project is a missing task here.
   */
  const numberForProject = (projectKey: string, taskKey: string): number | undefined => {
    if (!taskKey.startsWith(`${projectKey}-`)) return undefined;
    return Number.parseInt(taskKey.slice(taskKey.indexOf('-') + 1), 10);
  };
  const findTask = (slug: string, key: string, taskKey: string) => {
    const number = numberForProject(key, taskKey);
    if (number === undefined) return undefined;
    return (tasksByProject.get(storeId(slug, key)) ?? []).find((task) => task.number === number);
  };

  return [
    http.post<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks',
      async ({ params, request }) => {
        const parsedParams = ProjectKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const parsed = CreateTaskRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        const { slug, key } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const id = storeId(slug, key);
        const list = tasksByProject.get(id) ?? [];
        const number = Math.max(0, ...list.map((task) => task.number)) + 1;
        const task: MockTask = {
          id: uuidv7(),
          key: `${key}-${String(number)}`,
          number,
          title: parsed.data.title,
          description: parsed.data.description,
          status: 'TODO',
          column: mockColumn(id, 'TODO'),
          // Only the author's id matters for later reads: `toTaskResponse` resolves the name from
          // the mutable per-set user each time, exactly like the api reading the live user row.
          author: { id: user.id, name: user.name },
          assignee: null,
          version: 1,
          createdAt: new Date().toISOString(),
          priority: 'MEDIUM',
          dueAt: null,
          blockedReason: null,
          workspaceSlug: slug,
          projectKey: key,
        };
        tasksByProject.set(id, [...list, task]);
        saveTasks();
        // Like the real create response for a task without a resolved source: no sourceMessage.
        return HttpResponse.json(toTaskResponse(task), { status: 201 });
      },
    ),
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/columns',
      ({ params }) => {
        const parsedParams = ProjectKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { slug, key } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        return HttpResponse.json(mockColumns(storeId(slug, key)));
      },
    ),
    // UL-293: the board in board order. A column lists its tasks by number until one is moved
    // on the board (UL-296), which numbers the places of its column.
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/board',
      ({ params }) => {
        const parsedParams = ProjectKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { slug, key } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const tasks = [...(tasksByProject.get(storeId(slug, key)) ?? [])]
          .sort(byBoardOrder)
          .map(toTaskResponse);
        const board: BoardResponse = {
          columns: mockColumns(storeId(slug, key)).map((column, index) => ({
            ...column,
            position: `a${String(index)}`,
            tasks: tasks
              .filter((task) => task.column.id === column.id)
              .map((task, taskIndex) => ({
                id: task.id,
                key: task.key,
                number: task.number,
                title: task.title,
                position: `a${String(taskIndex)}`,
                priority: task.priority,
                assignee: task.assignee,
                dueAt: task.dueAt,
                blockedReason: task.blockedReason,
                version: task.version,
              })),
          })),
        };
        return HttpResponse.json(board);
      },
    ),
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/assignees',
      ({ params }) => {
        const parsedParams = ProjectKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { slug, key } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        return HttpResponse.json([{ id: user.id, name: user.name }]);
      },
    ),
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks',
      ({ params }) => {
        const parsedParams = ProjectKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { slug, key } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const items = [...(tasksByProject.get(storeId(slug, key)) ?? [])]
          .sort((a, b) => a.number - b.number)
          // The list pays no per-row channel access check: sourceMessage stays out entirely.
          .map(toTaskResponse);
        return HttpResponse.json(items);
      },
    ),
    // Before `tasks/:taskKey`, like the api route: `mentions` is not a task key (UL-291).
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks/mentions',
      ({ params, request }) => {
        const parsedParams = ProjectKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const parsedQuery = TaskMentionsQuerySchema.safeParse({
          keys: new URL(request.url).searchParams.get('keys') ?? undefined,
        });
        if (!parsedQuery.success) {
          return validationFailed(parsedQuery.error.issues);
        }
        const { slug, key } = parsedParams.data;
        // Missing and hidden tasks are both just absent, and so is an unknown project.
        if (!findProject(slug, key)) return HttpResponse.json([]);
        const found = parsedQuery.data.keys
          .map((taskKey) => findTask(slug, key, taskKey))
          .filter((task) => task !== undefined)
          .sort((a, b) => a.number - b.number)
          .map((task) => {
            const { key: taskKey, title, status } = toTaskResponse(task);
            return { key: taskKey, title, status };
          });
        return HttpResponse.json(found);
      },
    ),
    http.get<{ slug: string; key: string; taskKey: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks/:taskKey',
      ({ params }) => {
        const parsedParams = TaskKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { slug, key, taskKey } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const task = findTask(slug, key, taskKey);
        if (!task) return taskNotFound();
        return HttpResponse.json(toDetailedTaskResponse(task));
      },
    ),
    http.patch<{ slug: string; key: string; taskKey: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks/:taskKey',
      async ({ params, request }) => {
        const parsedParams = TaskKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const parsed = UpdateTaskRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        const { slug, key, taskKey } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const id = storeId(slug, key);
        const list = tasksByProject.get(id) ?? [];
        const task = findTask(slug, key, taskKey);
        if (!task) return taskNotFound();
        if (task.version !== parsed.data.version) {
          return HttpResponse.json(
            {
              statusCode: 409,
              code: 'task.version_conflict',
              message: 'The task has been changed by someone else',
              error: 'Conflict',
              task: toDetailedTaskResponse(task),
            },
            { status: 409 },
          );
        }
        const title = parsed.data.title ?? task.title;
        const description = parsed.data.description ?? task.description;
        let column = columnOf(task);
        const columnId = parsed.data.columnId?.toLowerCase();
        if (columnId !== undefined && columnId !== column.id) {
          // Like the api: only a column of the task's own project is a status (UL-280).
          const target = mockColumns(id).find((item) => item.id === columnId);
          if (!target) {
            return HttpResponse.json(
              {
                statusCode: 400,
                code: 'task.column_not_in_project',
                message: 'The column does not belong to the project of the task',
                error: 'Bad Request',
              },
              { status: 400 },
            );
          }
          column = target;
        }
        const currentAssigneeId = task.assignee?.id ?? null;
        // Like the api: uuids compare in lower case; `null` (unassign) and absent stay apart.
        const assigneeId =
          parsed.data.assigneeId === undefined
            ? currentAssigneeId
            : (parsed.data.assigneeId?.toLowerCase() ?? null);
        // Like the api: only a project member may be assigned, and the mock project's only
        // member is the current user.
        if (assigneeId !== currentAssigneeId && assigneeId !== null && assigneeId !== user.id) {
          return HttpResponse.json(
            {
              statusCode: 400,
              code: 'task.assignee_not_member',
              message: 'The assignee must be a member of the project',
              error: 'Bad Request',
            },
            { status: 400 },
          );
        }
        const current = toTaskResponse(task);
        const priority = parsed.data.priority ?? current.priority;
        // Like the api: any offset in, canonical UTC milliseconds out; `null` clears.
        const dueAt =
          parsed.data.dueAt === undefined
            ? current.dueAt
            : parsed.data.dueAt === null
              ? null
              : new Date(parsed.data.dueAt).toISOString();
        const blockedReason =
          parsed.data.blockedReason === undefined
            ? current.blockedReason
            : parsed.data.blockedReason;
        // A no-op writes nothing and does not increment the version: it represents a state
        // change, and incrementing it would conflict other editors even though nothing changed.
        if (
          title === task.title &&
          description === task.description &&
          column.id === columnOf(task).id &&
          assigneeId === currentAssigneeId &&
          priority === current.priority &&
          dueAt === current.dueAt &&
          blockedReason === current.blockedReason
        ) {
          return HttpResponse.json(toDetailedTaskResponse(task));
        }
        const updated: MockTask = {
          ...task,
          title,
          description,
          status: column.category,
          column,
          assignee: assigneeId === null ? null : { id: user.id, name: user.name },
          priority,
          dueAt,
          blockedReason,
          version: task.version + 1,
        };
        tasksByProject.set(
          id,
          list.map((item) => (item.number === task.number ? updated : item)),
        );
        saveTasks();
        return HttpResponse.json(toDetailedTaskResponse(updated));
      },
    ),
    // UL-296: a move on the board, with the neighbours that name the slot.
    http.post<{ slug: string; key: string; taskKey: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks/:taskKey/move',
      async ({ params, request }) => {
        const parsedParams = TaskKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const parsed = MoveTaskRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        const { slug, key, taskKey } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const id = storeId(slug, key);
        const list = tasksByProject.get(id) ?? [];
        const task = findTask(slug, key, taskKey);
        if (!task) return taskNotFound();
        const { toColumnId, beforeId, afterId, version } = parsed.data;
        if (task.version !== version) {
          return HttpResponse.json(
            {
              statusCode: 409,
              code: 'task.version_conflict',
              message: 'The task has been changed by someone else',
              error: 'Conflict',
              task: toDetailedTaskResponse(task),
            },
            { status: 409 },
          );
        }
        const refused = (code: string, message: string) =>
          HttpResponse.json(
            { statusCode: 400, code, message, error: 'Bad Request' },
            { status: 400 },
          );
        const column = mockColumns(id).find((item) => item.id === toColumnId);
        if (!column) {
          return refused(
            'task.column_not_in_project',
            'The column does not belong to the project of the task',
          );
        }
        const others = list
          .filter((item) => item.number !== task.number && columnOf(item).id === column.id)
          .sort(byBoardOrder);
        const neighbours = [beforeId, afterId].filter((neighbour) => neighbour !== null);
        if (neighbours.some((neighbour) => !others.some((item) => item.id === neighbour))) {
          return refused(
            'task.move_neighbor_invalid',
            'A move neighbor is not a task of the target column',
          );
        }
        // Like the api: the neighbours named stand next to each other, and a side left empty is the
        // edge of the column.
        const slot = beforeId !== null ? others.findIndex((item) => item.id === beforeId) + 1 : 0;
        if ((others[slot]?.id ?? null) !== afterId) {
          return refused(
            'task.move_neighbors_not_adjacent',
            'The move neighbors are not next to each other',
          );
        }
        const moved: MockTask = {
          ...task,
          status: column.category,
          column,
          version: task.version + 1,
        };
        others.splice(slot, 0, moved);
        const places = new Map(others.map((item, index) => [item.number, index + 1]));
        tasksByProject.set(
          id,
          list.map((item) => {
            const rank = places.get(item.number);
            if (rank === undefined) return item;
            return { ...(item.number === moved.number ? moved : item), rank };
          }),
        );
        saveTasks();
        return HttpResponse.json({
          ...toDetailedTaskResponse(moved),
          position: `a${String(slot)}`,
        });
      },
    ),
    // Task files (UL-286): the mock attaches any well-formed file id and answers the row the
    // card lists; a repeated attach answers the stored row, like the api's idempotent attach.
    http.post<{ slug: string; key: string; taskKey: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks/:taskKey/files',
      async ({ params, request }) => {
        const parsedParams = TaskKeyParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const parsed = AttachTaskFileRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        const { slug, key, taskKey } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const task = findTask(slug, key, taskKey);
        if (!task) return taskNotFound();
        const existing = (task.files ?? []).find((file) => file.id === parsed.data.fileId);
        const file: TaskFile =
          existing ??
          ({
            id: parsed.data.fileId,
            uploaderId: user.id,
            name: 'attachment.bin',
            size: 1024,
            mime: 'application/octet-stream',
            status: 'READY',
            width: null,
            height: null,
            createdAt: new Date().toISOString(),
          } satisfies TaskFile);
        if (!existing) {
          const updated: MockTask = { ...task, files: [...(task.files ?? []), file] };
          tasksByProject.set(
            storeId(slug, key),
            (tasksByProject.get(storeId(slug, key)) ?? []).map((item) =>
              item.number === task.number ? updated : item,
            ),
          );
          saveTasks();
        }
        return HttpResponse.json(file, { status: 201 });
      },
    ),
    http.delete<{ slug: string; key: string; taskKey: string; fileId: string }>(
      '*/api/workspaces/:slug/projects/:key/tasks/:taskKey/files/:fileId',
      ({ params }) => {
        const parsedParams = TaskFileParamsSchema.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { slug, key, taskKey, fileId } = parsedParams.data;
        if (!findProject(slug, key)) return projectNotFound();
        const task = findTask(slug, key, taskKey);
        if (!task) return taskNotFound();
        const files = task.files ?? [];
        if (!files.some((file) => file.id === fileId)) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'task.attachment_not_found',
              message: 'The file is not attached to the task',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        const updated: MockTask = {
          ...task,
          files: files.filter((file) => file.id !== fileId),
        };
        tasksByProject.set(
          storeId(slug, key),
          (tasksByProject.get(storeId(slug, key)) ?? []).map((item) =>
            item.number === task.number ? updated : item,
          ),
        );
        saveTasks();
        return new HttpResponse(null, { status: 204 });
      },
    ),
  ];
}

/**
 * The api exception filter's exact generic 500 envelope for the task PATCH — without the
 * `error` field Nest adds to its own exceptions, because an unexpected error never reaches one.
 * A 5xx is not documented in OpenAPI (like other endpoints), so tests that need the failure
 * path apply this override explicitly: `server.use(mockTaskUpdateServerError())`.
 */
export function mockTaskUpdateServerError() {
  return http.patch('*/api/workspaces/:slug/projects/:key/tasks/:taskKey', () =>
    HttpResponse.json(
      {
        statusCode: 500,
        code: 'server.internal',
        message: 'Internal server error',
      },
      { status: 500 },
    ),
  );
}

/** Seeded colleagues of every mock workspace; the caller's own row is added per session. */
const SEED_MEMBER_MARIA: WorkspaceMember = {
  userId: '019a8f00-0000-7000-8000-000000000201',
  name: 'Мария Соколова',
  role: 'ADMIN',
};
const SEED_MEMBER_DMITRY: WorkspaceMember = {
  userId: '019a8f00-0000-7000-8000-000000000202',
  name: 'Дмитрий Лебедев',
  role: 'MEMBER',
};

/**
 * Member mocks mirror the UL-151 contract and the ADR-0002 matrix: GET answers
 * WorkspaceMember[] ordered like the api (name, then userId); PATCH
 * .../members/:userId/role passes only for the owner session and only between ADMIN and
 * MEMBER — the owner row and the OWNER value are refused with 403. The caller's own row
 * reports the session role like workspace details do: MEMBER under `msw-member-token`,
 * OWNER otherwise, so the roster always includes the viewer.
 */
function createMemberHandlers(workspaces: Map<string, MockWorkspace>) {
  const members = loadMap<WorkspaceMember[]>(MEMBERS_KEY);

  const membersOf = (slug: string): WorkspaceMember[] => {
    let list = members.get(slug);
    if (!list) {
      list = [
        { userId: currentUser.id, name: currentUser.name, role: 'OWNER' },
        // Copies: a PATCH mutates the row, and the seed must stay the same for every workspace.
        { ...SEED_MEMBER_MARIA },
        { ...SEED_MEMBER_DMITRY },
      ];
      members.set(slug, list);
      saveMap(MEMBERS_KEY, members);
    }
    return list;
  };

  return [
    http.get<{ slug: string }>('*/api/workspaces/:slug/members', ({ params, request }) => {
      const workspace = workspaces.get(params.slug);
      if (!workspace) return workspaceNotFound();
      const viewerMember = isMember(request);
      const items = membersOf(params.slug)
        .map((member) =>
          member.userId === currentUser.id && viewerMember
            ? { ...member, role: 'MEMBER' as const }
            : member,
        )
        .sort(
          (a, b) =>
            projectNameCollator.compare(a.name, b.name) ||
            (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0),
        );
      return HttpResponse.json(items);
    }),
    // UL-237 snapshot: the signed-in user and every second member (in list order) are online.
    http.get<{ slug: string }>('*/api/workspaces/:slug/presence', ({ params }) => {
      if (!workspaces.get(params.slug)) return workspaceNotFound();
      const onlineUserIds = membersOf(params.slug)
        .filter((member, index) => member.userId === currentUser.id || index % 2 === 0)
        .map((member) => member.userId);
      return HttpResponse.json({ onlineUserIds });
    }),
    http.patch<{ slug: string; userId: string }>(
      '*/api/workspaces/:slug/members/:userId/role',
      async ({ params, request }) => {
        const workspace = workspaces.get(params.slug);
        if (!workspace) return workspaceNotFound();
        // ADR-0002 §2: only the owner passes the role gate.
        if (isMember(request)) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'workspace.role_change_forbidden',
              message: 'Role change forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        const parsed = ChangeWorkspaceMemberRoleRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        const list = membersOf(params.slug);
        const member = list.find((item) => item.userId === params.userId);
        if (!member) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'workspace.member_not_found',
              message: 'Workspace member not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        const newRole = parsed.data.role;
        const allowed =
          (member.role === 'ADMIN' && newRole === 'MEMBER') ||
          (member.role === 'MEMBER' && newRole === 'ADMIN');
        if (!allowed) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'workspace.role_change_forbidden',
              message: 'Role change forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        member.role = newRole;
        saveMap(MEMBERS_KEY, members);
        return HttpResponse.json(member);
      },
    ),
    // UL-877: like the api, only the owner transfers the workspace, and a repeat by the former
    // owner answers the same. The mock never asks to confirm the identity.
    http.post<{ slug: string; userId: string }>(
      '*/api/workspaces/:slug/members/:userId/ownership',
      ({ params, request }) => {
        if (!workspaces.get(params.slug)) return workspaceNotFound();
        const list = membersOf(params.slug);
        const viewer = list.find((item) => item.userId === currentUser.id);
        const target = list.find((item) => item.userId === params.userId.toLowerCase());
        if (!target) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'workspace.member_not_found',
              message: 'Workspace member not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        const repeated = viewer?.role === 'ADMIN' && target.role === 'OWNER';
        const allowed = viewer?.role === 'OWNER' && target !== viewer;
        if (!viewer || isMember(request) || !(allowed || repeated)) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'workspace.transfer_forbidden',
              message: 'Only the owner can transfer the workspace to another member',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        viewer.role = 'ADMIN';
        target.role = 'OWNER';
        saveMap(MEMBERS_KEY, members);
        return HttpResponse.json(target);
      },
    ),
  ];
}

interface MockChannel {
  id: string;
  workspaceSlug: string;
  projectKey: string | null;
  name: string;
  description: string;
  type: 'PUBLIC' | 'PRIVATE' | 'DM' | 'GROUP';
  directMessagePeer?: DirectMessagePeer;
  /** A `GROUP`'s creator; with `groupMembers`, who may see it, like the api's `channel_members`. */
  createdById?: string;
  /** Every participant of a `GROUP`, the creator included. */
  groupMembers?: DirectMessagePeer[];
  /** Legacy persisted rows may lack this field; normalize to `null` after loading. */
  archivedAt?: string | null;
}

/**
 * The mock user's read pointers (UL-229), shared by the channel lists and the message handlers.
 * Unread means foreign positions above the pointer, never `last seq − pointer`: the reader's own
 * messages are excluded and deleted foreign rows still occupy their positions (UL-787). In memory
 * only: a reload starts with everything unread, which is what a new reader sees.
 */
interface MockReadState {
  pointers: Map<string, number>;
  /** The newest seq of a channel; the message handlers fill it in. */
  lastSeq: (channelId: string) => number;
  /** Foreign messages above a read pointer; the message handlers fill it in. */
  foreignAfter: (channelId: string, lastReadSeq: number) => number;
  /** Whether a foreign message lies in `(fromExclusive, toExclusive)`. */
  hasForeignBetween: (channelId: string, fromExclusive: number, toExclusive: number) => boolean;
}

function mockUnread(readState: MockReadState, channelId: string) {
  const lastSeq = readState.lastSeq(channelId);
  const lastReadSeq = Math.min(readState.pointers.get(channelId) ?? 0, lastSeq);
  // The mock writes no mention rows: the mention badge (UL-236) stays at zero in the demo.
  return {
    lastReadSeq: String(lastReadSeq),
    unreadCount: readState.foreignAfter(channelId, lastReadSeq),
    mentionCount: 0,
  };
}

/** An explicit read mark may cross skipped positions: the person asked for exactly that. */
function markMockRead(readState: MockReadState, channelId: string, seq: number) {
  const clamped = Math.min(seq, readState.lastSeq(channelId));
  readState.pointers.set(channelId, Math.max(readState.pointers.get(channelId) ?? 0, clamped));
}

/**
 * The server rule for the sender's own message: it never jumps over foreign unread rows once a
 * read-state row exists. Without that row the server starts the first own send at its own seq
 * unconditionally (UL-787), rather than turning all earlier history unread.
 */
function markMockOwnMessage(readState: MockReadState, channelId: string, seq: number) {
  if (!readState.pointers.has(channelId)) {
    readState.pointers.set(channelId, seq);
    return;
  }
  const current = readState.pointers.get(channelId) ?? 0;
  if (seq <= current || readState.hasForeignBetween(channelId, current, seq)) return;
  readState.pointers.set(channelId, seq);
}

/**
 * Channel mocks mirror the channel contract: a project-scoped list, create, get-by-id and update
 * (the private channel roster is `createChannelMemberHandlers`). The api hides a channel from a
 * caller outside its project, and a PRIVATE one from everyone outside the channel; the mock has
 * no project membership model, so every caller sees every channel — visibility itself is covered
 * by the api's integration tests. Channel ids are UUIDv7, like the database makes them.
 */
function createChannelHandlers(
  workspaces: Map<string, MockWorkspace>,
  projects: Map<string, MockProject>,
  channels: Map<string, MockChannel>,
  rosters: Map<string, MockChannelMember[]>,
  readState: MockReadState,
) {
  const canManage = (channel: MockChannel, request: Request) =>
    canManageMockChannel(channel, rosters.get(channel.id), request);
  // The same map the project handlers write to: a project created a moment ago exists here
  // even when localStorage is unavailable or its write failed (storage is only a backup).
  const projectExists = (slug: string, key: string) => projects.has(`${slug}#${key}`);

  const workspaceNotFound = () =>
    HttpResponse.json(
      {
        statusCode: 404,
        code: 'workspace.not_found',
        message: 'Workspace not found',
        error: 'Not Found',
      },
      { status: 404 },
    );
  const projectNotFound = () =>
    HttpResponse.json(
      {
        statusCode: 404,
        code: 'project.not_found',
        message: 'Project not found',
        error: 'Not Found',
      },
      { status: 404 },
    );
  const channelNotFound = () =>
    HttpResponse.json(
      {
        statusCode: 404,
        code: 'channel.not_found',
        message: 'Channel not found',
        error: 'Not Found',
      },
      { status: 404 },
    );
  // The api's partial unique index is on `(workspace_id, lower(name))`: names collide when their
  // lowercase forms are equal, so "Ёлка" and "ёлка" collide but "елка" and "ёлка" do not.
  const nameTaken = (slug: string, name: string, exceptId?: string) =>
    [...channels.values()].some(
      (channel) =>
        channel.workspaceSlug === slug &&
        channel.id !== exceptId &&
        channel.name.toLowerCase() === name.toLowerCase(),
    );
  const channelNameTaken = (name: string) =>
    HttpResponse.json(
      {
        statusCode: 409,
        code: 'channel.name_taken',
        message: `Channel name "${name}" is already taken`,
        error: 'Conflict',
        issues: [
          { path: 'name', code: 'channel.name_taken', message: 'This name is already taken' },
        ],
      },
      { status: 409 },
    );
  /** The participants of a group other than the mock user, or `undefined` when not in it. */
  const othersInGroup = (channel: MockChannel) =>
    channel.groupMembers?.some(({ userId }) => userId === currentUser.id)
      ? channel.groupMembers.filter(({ userId }) => userId !== currentUser.id)
      : undefined;
  const toChannelResponse = (channel: MockChannel) => ({
    id: channel.id,
    name: channel.name,
    description: channel.description,
    type: channel.type,
    archivedAt: channel.archivedAt,
    projectKey: channel.projectKey,
  });

  return [
    http.get<{ slug: string }>('*/api/workspaces/:slug/group-conversations', ({ params }) => {
      if (!workspaces.has(params.slug)) return workspaceNotFound();
      // Only the groups the mock user is in, like the api.
      return HttpResponse.json(
        [...channels.values()]
          .flatMap((channel) => {
            const participants = channel.workspaceSlug === params.slug && othersInGroup(channel);
            return participants
              ? [{ channelId: channel.id, participants, ...mockUnread(readState, channel.id) }]
              : [];
          })
          .reverse(),
      );
    }),
    http.post<{ slug: string }>(
      '*/api/workspaces/:slug/group-conversations',
      async ({ params, request }) => {
        const parsed = CreateGroupConversationRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) return validationFailed(parsed.error.issues);
        if (!workspaces.has(params.slug)) return workspaceNotFound();

        const userIds = parsed.data.userIds.map((id) => id.toLowerCase());
        if (userIds.includes(currentUser.id)) {
          return HttpResponse.json({ statusCode: 400, code: 'request.invalid' }, { status: 400 });
        }
        const roster = loadMap<WorkspaceMember[]>(MEMBERS_KEY).get(params.slug) ?? [
          SEED_MEMBER_MARIA,
          SEED_MEMBER_DMITRY,
        ];
        const participants = roster
          .filter(({ userId }) => userIds.includes(userId))
          .map(({ userId, name }) => ({ userId, name, active: true }));
        if (participants.length !== userIds.length) {
          return HttpResponse.json(
            { statusCode: 404, code: 'workspace.member_not_found' },
            { status: 404 },
          );
        }
        const channel: MockChannel = {
          id: uuidv7(),
          workspaceSlug: params.slug,
          projectKey: null,
          name: '',
          description: '',
          type: 'GROUP',
          archivedAt: null,
          createdById: currentUser.id,
          groupMembers: [
            { userId: currentUser.id, name: currentUser.name, active: true },
            ...participants,
          ],
        };
        channels.set(channel.id, channel);
        saveMap(CHANNELS_KEY, channels);
        return HttpResponse.json({ channelId: channel.id }, { status: 201 });
      },
    ),
    http.get<{ slug: string }>('*/api/workspaces/:slug/direct-messages', ({ params }) => {
      if (!workspaces.has(params.slug)) return workspaceNotFound();
      const conversations = [...channels.values()].flatMap((channel) =>
        channel.workspaceSlug === params.slug && channel.directMessagePeer
          ? [
              {
                channelId: channel.id,
                peer: channel.directMessagePeer,
                ...mockUnread(readState, channel.id),
              },
            ]
          : [],
      );
      return HttpResponse.json(conversations.reverse());
    }),
    http.post<{ slug: string }>(
      '*/api/workspaces/:slug/direct-messages',
      async ({ params, request }) => {
        const parsed = OpenDirectMessageRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) return validationFailed(parsed.error.issues);
        if (!workspaces.has(params.slug)) return workspaceNotFound();

        const userId = parsed.data.userId.toLowerCase();
        if (userId === currentUser.id) {
          return HttpResponse.json({ statusCode: 403, code: 'channel.dm_self' }, { status: 403 });
        }
        const roster = loadMap<WorkspaceMember[]>(MEMBERS_KEY).get(params.slug) ?? [
          SEED_MEMBER_MARIA,
          SEED_MEMBER_DMITRY,
        ];
        const peer = roster.find((member) => member.userId === userId);
        if (!peer) {
          return HttpResponse.json(
            { statusCode: 404, code: 'workspace.member_not_found' },
            { status: 404 },
          );
        }

        const existing = [...channels.values()].find(
          (channel) =>
            channel.workspaceSlug === params.slug && channel.directMessagePeer?.userId === userId,
        );
        if (existing) return HttpResponse.json({ channelId: existing.id });
        const channel: MockChannel = {
          id: uuidv7(),
          workspaceSlug: params.slug,
          projectKey: null,
          name: '',
          description: '',
          type: 'DM',
          archivedAt: null,
          directMessagePeer: { userId, name: peer.name, active: true },
        };
        channels.set(channel.id, channel);
        saveMap(CHANNELS_KEY, channels);
        return HttpResponse.json({ channelId: channel.id });
      },
    ),
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/channels',
      ({ params }) => {
        if (!workspaces.get(params.slug)) return workspaceNotFound();
        if (!projectExists(params.slug, params.key)) return projectNotFound();
        const items = [...channels.values()]
          .filter(
            (channel) => channel.workspaceSlug === params.slug && channel.projectKey === params.key,
          )
          .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
          .map((channel) => ({
            ...toChannelResponse(channel),
            ...mockUnread(readState, channel.id),
          }));
        return HttpResponse.json(items);
      },
    ),
    http.post<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/channels',
      async ({ params, request }) => {
        const parsed = CreateChannelRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        if (!workspaces.get(params.slug)) return workspaceNotFound();
        if (!projectExists(params.slug, params.key)) return projectNotFound();
        const { name, description, type } = parsed.data;
        if (nameTaken(params.slug, name)) return channelNameTaken(name);
        const channel: MockChannel = {
          id: uuidv7(),
          workspaceSlug: params.slug,
          projectKey: params.key,
          name,
          description,
          type,
          archivedAt: null,
        };
        channels.set(channel.id, channel);
        saveMap(CHANNELS_KEY, channels);
        return HttpResponse.json(toChannelResponse(channel), { status: 201 });
      },
    ),
    http.get<{ slug: string; channelId: string }>(
      '*/api/workspaces/:slug/channels/:channelId',
      ({ params, request }) => {
        if (!workspaces.get(params.slug)) return workspaceNotFound();
        const channel = channels.get(params.channelId);
        // An id minted under another workspace answers 404 under this slug, like the api.
        if (channel?.workspaceSlug !== params.slug) return channelNotFound();
        const groupParticipants = othersInGroup(channel);
        // A group is readable only by its participants.
        if (channel.type === 'GROUP' && !groupParticipants) return channelNotFound();
        return HttpResponse.json({
          ...toChannelResponse(channel),
          canManageChannel: canManage(channel, request),
          directMessagePeer: channel.directMessagePeer,
          groupParticipants,
        });
      },
    ),
    // Leaving a PRIVATE channel (UL-463) or a group (UL-475), like the api: anything else, or a
    // channel the mock user is not in, answers 404. A PRIVATE roster without a row yet means the
    // mock user created the channel and is its admin. When the last admin leaves, the role goes
    // to the earliest remaining member (ADR-0002 §6); the channel is archived when nobody stays.
    http.post<{ slug: string; channelId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/leave',
      ({ params }) => {
        const channel = channels.get(params.channelId);
        if (!workspaces.get(params.slug) || channel?.workspaceSlug !== params.slug) {
          return channelNotFound();
        }
        if (channel.type === 'GROUP') {
          if (!othersInGroup(channel)) return channelNotFound();
          channels.set(channel.id, {
            ...channel,
            groupMembers: channel.groupMembers?.filter(({ userId }) => userId !== currentUser.id),
          });
          saveMap(CHANNELS_KEY, channels);
          return new HttpResponse(null, { status: 204 });
        }
        if (channel.type !== 'PRIVATE') return channelNotFound();
        const roster = rosters.get(channel.id) ?? [
          { userId: currentUser.id, name: currentUser.name, role: 'ADMIN' as const },
        ];
        const leaver = roster.find(({ userId }) => userId === currentUser.id);
        if (!leaver) return channelNotFound();
        const rest = roster.filter((member) => member !== leaver);
        const [successor] = rest;
        const handOver = leaver.role === 'ADMIN' && !rest.some(({ role }) => role === 'ADMIN');
        rosters.set(
          channel.id,
          rest.map((member) =>
            handOver && member === successor ? { ...member, role: 'ADMIN' as const } : member,
          ),
        );
        saveMap(CHANNEL_ROSTERS_KEY, rosters);
        if (handOver && !successor && channel.archivedAt === null) {
          channels.set(channel.id, { ...channel, archivedAt: new Date().toISOString() });
          saveMap(CHANNELS_KEY, channels);
        }
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.patch<{ slug: string; channelId: string }>(
      '*/api/workspaces/:slug/channels/:channelId',
      async ({ params, request }) => {
        const parsed = UpdateChannelRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }
        if (!workspaces.get(params.slug)) return workspaceNotFound();
        const channel = channels.get(params.channelId);
        if (channel?.workspaceSlug !== params.slug) return channelNotFound();
        if (!canManage(channel, request)) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'channel.update_forbidden',
              message: 'Channel update forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        const { name, description, archived } = parsed.data;
        if (name !== undefined && nameTaken(params.slug, name, channel.id)) {
          return channelNameTaken(name);
        }
        const updated: MockChannel = {
          ...channel,
          name: name ?? channel.name,
          description: description ?? channel.description,
          archivedAt: archived ? new Date().toISOString() : channel.archivedAt,
        };
        channels.set(channel.id, updated);
        saveMap(CHANNELS_KEY, channels);
        return HttpResponse.json(toChannelResponse(updated));
      },
    ),
  ];
}

interface MockChannelMember {
  userId: string;
  name: string;
  role: 'ADMIN' | 'MEMBER';
}

interface MockChannelInvite {
  id: string;
  channelId: string;
  recipientId: string;
  expiresAt: string;
}

const CHANNEL_INVITE_TTL_MS = 24 * 60 * 60 * 1_000;

const channelError = (statusCode: 403 | 404 | 409, code: string, message: string) =>
  HttpResponse.json(
    {
      statusCode,
      code,
      message,
      error: { 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' }[statusCode],
    },
    { status: statusCode },
  );

/**
 * Whether the signed-in user is ADMIN in a channel roster. The channel role does not depend on
 * the workspace role, so `MEMBER_BEARER` does not change it. No roster yet means the user created
 * the channel and is its admin (`rosterOf` below starts every roster that way, like the api).
 */
const isChannelAdmin = (roster: MockChannelMember[] | undefined) =>
  !roster || roster.some(({ userId, role }) => userId === currentUser.id && role === 'ADMIN');

/**
 * The PRIVATE channel roster and invitations (UL-179), kept in localStorage like the channels:
 * a copied invitation link opened in a new tab (a new handler set) still finds its invitation. The signed-in
 * user is the channel admin (they created it) until the roster says otherwise; the channel role
 * does not depend on the workspace role, so the `MEMBER_BEARER` caller is a channel admin too
 * while the roster says so. The workspace seed people stand in for the project members who
 * can be invited. One person uses the mock, so whoever opens an invitation link accepts it for
 * its recipient. Only PRIVATE channels have a roster, like the api.
 */
function createChannelMemberHandlers(
  workspaces: Map<string, MockWorkspace>,
  channels: Map<string, MockChannel>,
  rosters: Map<string, MockChannelMember[]>,
) {
  // Invitations are read from storage on every request so another tab's changes show up; once a
  // write fails, storage is stale and the in-memory copy is the truth until a write succeeds.
  let cachedInvites = new Map<string, MockChannelInvite>();
  let invitesStored = true;
  const readInvites = () =>
    invitesStored ? loadMap(CHANNEL_INVITES_KEY, cachedInvites) : cachedInvites;
  const saveRosters = () => {
    saveMap(CHANNEL_ROSTERS_KEY, rosters);
  };
  const saveInvites = (invites: Map<string, MockChannelInvite>) => {
    cachedInvites = invites;
    invitesStored = saveMap(CHANNEL_INVITES_KEY, invites);
  };
  const people = [
    { userId: currentUser.id, name: currentUser.name },
    SEED_MEMBER_MARIA,
    SEED_MEMBER_DMITRY,
  ];

  const rosterOf = (channelId: string) => {
    let roster = rosters.get(channelId);
    if (!roster) {
      roster = [{ userId: currentUser.id, name: currentUser.name, role: 'ADMIN' }];
      rosters.set(channelId, roster);
      saveRosters();
    }
    return roster;
  };
  const projectChannel = (slug: string, channelId: string) => {
    const channel = channels.get(channelId);
    return workspaces.has(slug) &&
      channel?.workspaceSlug === slug &&
      (channel.type === 'PRIVATE' || channel.type === 'PUBLIC')
      ? channel
      : undefined;
  };
  const privateChannel = (slug: string, channelId: string) => {
    const channel = projectChannel(slug, channelId);
    return channel?.type === 'PRIVATE' ? channel : undefined;
  };
  const membersOf = (channel: MockChannel): MockChannelMember[] => {
    const roster = rosterOf(channel.id);
    if (channel.type === 'PRIVATE') return roster;
    return people.map((person) => ({
      ...person,
      role: roster.find(({ userId }) => userId === person.userId)?.role ?? 'MEMBER',
    }));
  };
  const channelNotFound = () => channelError(404, 'channel.not_found', 'Channel not found');

  return [
    http.get<{ slug: string; channelId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/members',
      ({ params }) => {
        const channel = projectChannel(params.slug, params.channelId);
        if (!channel) return channelNotFound();
        const roster = membersOf(channel);
        const isAdmin = channel.type === 'PRIVATE' && isChannelAdmin(roster);
        const canInvite = isAdmin && !channel.archivedAt;
        return HttpResponse.json({
          canInvite,
          inviteCandidates: canInvite
            ? people
                .filter((person) => !roster.some((member) => member.userId === person.userId))
                .map(({ userId, name }) => ({ userId, name }))
            : [],
          members: roster.map((member) => ({
            ...member,
            canRemove: isAdmin && member.userId !== currentUser.id,
          })),
        });
      },
    ),
    http.patch<{ slug: string; channelId: string; userId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/members/:userId',
      async ({ params, request }) => {
        const parsed = UpdateChannelMemberRoleRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) return validationFailed(parsed.error.issues);

        const channel = projectChannel(params.slug, params.channelId);
        if (!channel) return channelNotFound();
        const members = membersOf(channel);
        const canChange =
          isChannelAdmin(rosterOf(channel.id)) || (channel.type === 'PUBLIC' && !isMember(request));
        if (channel.archivedAt || !canChange) {
          return channelError(403, 'channel.member_role_change_forbidden', 'Role change forbidden');
        }

        const target = members.find(({ userId }) => userId === params.userId.toLowerCase());
        if (!target)
          return channelError(404, 'channel.member_not_found', 'Channel member not found');
        const { role } = parsed.data;
        if (target.role === role) return new HttpResponse(null, { status: 204 });
        if (
          role === 'MEMBER' &&
          !members.some(({ userId, role }) => userId !== target.userId && role === 'ADMIN')
        ) {
          return channelError(
            409,
            'channel.last_admin',
            'The last channel admin cannot be demoted',
          );
        }

        const roster = rosterOf(channel.id);
        const stored = roster.find(({ userId }) => userId === target.userId);
        if (stored) {
          stored.role = role;
        } else {
          roster.push({ ...target, role });
        }
        saveRosters();
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.get<{ slug: string; channelId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/invites',
      ({ params }) => {
        const channel = privateChannel(params.slug, params.channelId);
        if (!channel) return channelNotFound();
        if (!isChannelAdmin(rosterOf(channel.id))) {
          return channelError(403, 'channel.invite_forbidden', 'Channel invitation forbidden');
        }
        if (channel.archivedAt) return HttpResponse.json([]);

        const now = Date.now();
        return HttpResponse.json(
          [...readInvites().values()]
            .filter(
              ({ channelId, expiresAt }) => channelId === channel.id && Date.parse(expiresAt) > now,
            )
            .sort(
              (left, right) =>
                left.expiresAt.localeCompare(right.expiresAt) || left.id.localeCompare(right.id),
            )
            .flatMap(({ id, recipientId, expiresAt }) => {
              const recipient = people.find(({ userId }) => userId === recipientId);
              return recipient
                ? [{ id, recipientId, recipientName: recipient.name, expiresAt }]
                : [];
            }),
        );
      },
    ),
    http.post<{ slug: string; channelId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/invites',
      async ({ params, request }) => {
        const parsed = CreateChannelInviteRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) return validationFailed(parsed.error.issues);
        const channel = privateChannel(params.slug, params.channelId);
        if (!channel) return channelNotFound();
        if (!isChannelAdmin(rosterOf(channel.id)) || channel.archivedAt) {
          return channelError(403, 'channel.invite_forbidden', 'Channel invitation forbidden');
        }
        const { recipientId } = parsed.data;
        if (!people.some((person) => person.userId === recipientId)) {
          return channelError(
            404,
            'channel.invite_recipient_not_found',
            'Active project member not found',
          );
        }
        if (rosterOf(channel.id).some((member) => member.userId === recipientId)) {
          return channelError(
            409,
            'channel.invite_already_member',
            'User already belongs to the channel',
          );
        }
        // A pending, unexpired invitation is returned again, like the api.
        const invites = readInvites();
        let invite = [...invites.values()].find(
          (entry) =>
            entry.channelId === channel.id &&
            entry.recipientId === recipientId &&
            Date.parse(entry.expiresAt) > Date.now(),
        );
        if (!invite) {
          invite = {
            id: uuidv7(),
            channelId: channel.id,
            recipientId,
            expiresAt: new Date(Date.now() + CHANNEL_INVITE_TTL_MS).toISOString(),
          };
          invites.set(invite.id, invite);
          saveInvites(invites);
        }
        const { id, expiresAt } = invite;
        return HttpResponse.json({ id, recipientId, expiresAt }, { status: 201 });
      },
    ),
    http.delete<{ slug: string; channelId: string; inviteId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/invites/:inviteId',
      ({ params }) => {
        const channel = privateChannel(params.slug, params.channelId);
        if (!channel) return channelNotFound();
        if (!isChannelAdmin(rosterOf(channel.id))) {
          return channelError(403, 'channel.invite_forbidden', 'Channel invitation forbidden');
        }
        const invites = readInvites();
        const invite = invites.get(params.inviteId);
        if (
          channel.archivedAt ||
          invite?.channelId !== channel.id ||
          Date.parse(invite.expiresAt) <= Date.now()
        ) {
          return channelError(404, 'invite.not_found', 'Invite not found');
        }

        invites.delete(invite.id);
        saveInvites(invites);
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.post<{ slug: string; channelId: string; inviteId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/invites/:inviteId/accept',
      ({ params }) => {
        const channel = privateChannel(params.slug, params.channelId);
        const invites = readInvites();
        const invite = invites.get(params.inviteId);
        if (!channel || channel.archivedAt || invite?.channelId !== channel.id) {
          return channelError(404, 'invite.not_found', 'Invite not found');
        }
        if (Date.parse(invite.expiresAt) <= Date.now()) {
          return HttpResponse.json(
            {
              statusCode: 410,
              code: 'invite.expired',
              message: 'Invite has expired',
              error: 'Gone',
            },
            { status: 410 },
          );
        }
        const person = people.find((entry) => entry.userId === invite.recipientId);
        const roster = rosterOf(channel.id);
        if (person && !roster.some((member) => member.userId === person.userId)) {
          roster.push({ userId: person.userId, name: person.name, role: 'MEMBER' });
        }
        invites.delete(invite.id);
        saveRosters();
        saveInvites(invites);
        return HttpResponse.json({
          id: channel.id,
          name: channel.name,
          description: channel.description,
          type: channel.type,
          archivedAt: channel.archivedAt ?? null,
        });
      },
    ),
    http.delete<{ slug: string; channelId: string; userId: string }>(
      '*/api/workspaces/:slug/channels/:channelId/members/:userId',
      ({ params }) => {
        const channel = privateChannel(params.slug, params.channelId);
        if (!channel) return channelNotFound();
        const roster = rosterOf(channel.id);
        if (!isChannelAdmin(roster) || params.userId.toLowerCase() === currentUser.id) {
          return channelError(
            403,
            'channel.member_remove_forbidden',
            'Removing this channel member is forbidden',
          );
        }
        const index = roster.findIndex((member) => member.userId === params.userId.toLowerCase());
        if (index === -1) {
          return channelError(404, 'channel.member_not_found', 'Channel member not found');
        }
        roster.splice(index, 1);
        saveRosters();
        return new HttpResponse(null, { status: 204 });
      },
    ),
  ];
}

interface MockMessage {
  id: string;
  seq: number;
  channelId: string;
  authorId: string;
  clientMsgId: string;
  body: string;
  createdAt: string;
  version: number;
  editedAt: string | null;
  deletedAt: string | null;
  /** Someone other than the author (a channel manager or workspace admin) deleted it (UL-478). */
  deletedByModerator: boolean;
  /** Only in seeded messages: no mock connects a repository. */
  pullRequest?: MessageResponse['pullRequest'];
}

/** As the api's `isOwnForUnread`: a message about a pull request is nobody's own (UL-1044). */
const isOwnForUnread = ({ authorId, pullRequest }: MockMessage) =>
  pullRequest === undefined && authorId === currentUser.id;

/**
 * Reactions of the mock feed (UL-246), in memory only: message id → emoji → user ids, in the
 * order each emoji was first put. Same rules as the api: idempotent put and take-back.
 */
const mockReactions = new Map<string, Map<string, Set<string>>>();

function reactionChips(messageId: string) {
  const byEmoji = mockReactions.get(messageId);
  if (!byEmoji) return [];
  return [...byEmoji]
    .filter(([, users]) => users.size > 0)
    .map(([emoji, users]) => ({ emoji, count: users.size, mine: users.has(currentUser.id) }));
}

function toMessageResponse(message: MockMessage) {
  return {
    ...message,
    seq: String(message.seq),
    deletedAt: message.deletedAt ?? null,
    deletedByModerator: message.deletedByModerator,
  };
}

/**
 * Stateful channel messages (UL-183): POST allocates the channel's next seq, GET pages it by
 * afterSeq/beforeSeq and a retry with the same clientMsgId returns the stored row. The map is in
 * localStorage like channels themselves, so a browser page reload still shows history.
 */
function normalizeMessage(
  message: Omit<MockMessage, 'version' | 'editedAt' | 'deletedByModerator'> &
    Partial<Pick<MockMessage, 'version' | 'editedAt' | 'deletedByModerator'>>,
): MockMessage {
  return {
    ...message,
    version: message.version ?? 1,
    editedAt: message.editedAt ?? null,
    deletedAt: message.deletedAt ?? null,
    deletedByModerator: message.deletedByModerator ?? false,
  };
}

/**
 * `canManageChannel` like the api's `channel.manage`: never for a DM or an archived channel.
 * The channel admin manages it whatever their workspace role, so a demotion through the roster
 * takes the settings away; a PUBLIC channel is managed by a workspace admin too (any caller but
 * `MEMBER_BEARER`), a PRIVATE one only by its channel admin.
 */
function canManageMockChannel(
  channel: MockChannel,
  roster: MockChannelMember[] | undefined,
  request: Request,
): boolean {
  if (channel.type === 'DM' || channel.type === 'GROUP' || channel.archivedAt !== null)
    return false;
  if (isChannelAdmin(roster)) return true;
  return channel.type === 'PUBLIC' && !isMember(request);
}

/**
 * Whether the mock user may read the channel, as the channel GET decides it: a `GROUP` only by its
 * participants. Admin roles never widen reading (ADR-0002 §4, UL-478).
 */
function canReadMockChannel(channel: MockChannel): boolean {
  return (
    channel.type !== 'GROUP' ||
    channel.groupMembers?.some(({ userId }) => userId === currentUser.id) === true
  );
}

function createMessageHandlers(
  channels: Map<string, MockChannel>,
  rosters: Map<string, MockChannelMember[]>,
  readState: MockReadState,
) {
  const messagesByChannel = loadMap<MockMessage[]>(MESSAGES_KEY);
  for (const [channelId, list] of messagesByChannel) {
    messagesByChannel.set(channelId, list.map(normalizeMessage));
  }
  readState.lastSeq = (channelId) => messagesByChannel.get(channelId)?.at(-1)?.seq ?? 0;
  readState.foreignAfter = (channelId, lastReadSeq) =>
    (messagesByChannel.get(channelId) ?? []).filter(
      (message) => message.seq > lastReadSeq && !isOwnForUnread(message),
    ).length;
  readState.hasForeignBetween = (channelId, fromExclusive, toExclusive) =>
    (messagesByChannel.get(channelId) ?? []).some(
      (message) =>
        message.seq > fromExclusive && message.seq < toExclusive && !isOwnForUnread(message),
    );
  const saved = new Map<string, { channelId: string; savedAt: string }>();
  const saveMessages = () => {
    saveMap(MESSAGES_KEY, messagesByChannel);
  };
  const channelNotFound = () =>
    HttpResponse.json(
      {
        statusCode: 404,
        code: 'channel.not_found',
        message: 'Channel not found',
        error: 'Not Found',
      },
      { status: 404 },
    );
  const allMessages = () => [...messagesByChannel.values()].flat();
  // Pins per channel (UL-248), newest first, as `{ messageId, pinnedById, pinnedAt }`.
  const pinsByChannel =
    loadMap<{ messageId: string; pinnedById: string; pinnedAt: string }[]>(PINS_KEY);
  const savePins = () => {
    saveMap(PINS_KEY, pinsByChannel);
  };
  const pinForbidden = () =>
    HttpResponse.json(
      {
        statusCode: 403,
        code: 'pin.forbidden',
        message: 'Pinning messages in this channel is forbidden',
        error: 'Forbidden',
      },
      { status: 403 },
    );
  const pinResponse = (
    channelId: string,
    pin: { messageId: string; pinnedById: string; pinnedAt: string },
    message: MockMessage,
  ) => ({ channelId, ...pin, message: toMessageResponse(message) });
  /** The channel the mock user may change pins in, or the error response (like the api). */
  const pinChannel = (params: { channelId: string; messageId: string }) => {
    const parsed = ChannelMessageParams.safeParse(params);
    if (!parsed.success) return { error: validationFailed(parsed.error.issues) };
    const channel = channels.get(parsed.data.channelId);
    if (!channel || !canReadMockChannel(channel)) return { error: channelNotFound() };
    if (channel.archivedAt !== null) return { error: pinForbidden() };
    return { ...parsed.data };
  };

  return [
    http.get<{ channelId: string }>('*/api/channels/:channelId/pins', ({ params }) => {
      const channel = channels.get(params.channelId);
      if (!channel || !canReadMockChannel(channel)) return channelNotFound();
      const list = messagesByChannel.get(params.channelId) ?? [];
      const pins = (pinsByChannel.get(params.channelId) ?? []).flatMap((pin) => {
        const message = list.find((item) => item.id === pin.messageId);
        return message?.deletedAt === null ? [pinResponse(params.channelId, pin, message)] : [];
      });
      return HttpResponse.json({ pins });
    }),

    http.put<{ channelId: string; messageId: string }>(
      '*/api/channels/:channelId/pins/:messageId',
      ({ params }) => {
        const target = pinChannel(params);
        if ('error' in target) return target.error;
        const { channelId, messageId } = target;
        const message = (messagesByChannel.get(channelId) ?? []).find(
          (item) => item.id === messageId && item.deletedAt === null,
        );
        if (!message) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'message.not_found',
              message: 'Message not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        const pins = pinsByChannel.get(channelId) ?? [];
        // Like the api: a second pin is no duplicate and keeps the first author and time.
        let pin = pins.find((item) => item.messageId === messageId);
        if (!pin) {
          pin = { messageId, pinnedById: currentUser.id, pinnedAt: new Date().toISOString() };
          pinsByChannel.set(channelId, [pin, ...pins]);
          savePins();
        }
        return HttpResponse.json(pinResponse(channelId, pin, message));
      },
    ),

    http.delete<{ channelId: string; messageId: string }>(
      '*/api/channels/:channelId/pins/:messageId',
      ({ params }) => {
        const target = pinChannel(params);
        if ('error' in target) return target.error;
        const { channelId, messageId } = target;
        const pins = pinsByChannel.get(channelId) ?? [];
        pinsByChannel.set(
          channelId,
          pins.filter((item) => item.messageId !== messageId),
        );
        savePins();
        return new HttpResponse(null, { status: 204 });
      },
    ),

    http.get<{ channelId: string }>('*/api/channels/:channelId/messages', ({ params, request }) => {
      const channelId = params.channelId;
      if (!channels.has(channelId)) return channelNotFound();
      // The real api's own query contract: the same digits, range, exclusivity and default limit.
      const query = GetMessagesQuery.safeParse(
        Object.fromEntries(new URL(request.url).searchParams),
      );
      if (!query.success) return validationFailed(query.error.issues);
      const { limit } = query.data;
      const afterSeq = query.data.afterSeq ?? null;
      const beforeSeq = query.data.beforeSeq ?? null;

      const sorted = [...(messagesByChannel.get(channelId) ?? [])].sort((a, b) => a.seq - b.seq);
      const respond = (page: MockMessage[], more: { hasMore: boolean; hasMoreAfter?: boolean }) =>
        HttpResponse.json({
          messages: page.map((message) => {
            const reactions = message.deletedAt === null ? reactionChips(message.id) : [];
            return reactions.length > 0
              ? { ...toMessageResponse(message), reactions }
              : toMessageResponse(message);
          }),
          ...more,
        });

      const { aroundSeq, aroundMessageId } = query.data;
      if (aroundSeq !== undefined || aroundMessageId !== undefined) {
        const seq =
          aroundMessageId === undefined
            ? Number(aroundSeq)
            : sorted.find((message) => message.id === aroundMessageId.toLowerCase())?.seq;
        if (seq === undefined) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'message.not_found',
              message: 'Message not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        const { before, after } = aroundSplit(limit);
        const older = sorted.filter((message) => message.seq < seq);
        const newer = sorted.filter((message) => message.seq >= seq);
        return respond(
          [...older.slice(Math.max(0, older.length - before)), ...newer.slice(0, after)],
          {
            hasMore: older.length > before,
            hasMoreAfter: newer.length > after,
          },
        );
      }

      let rows = sorted;
      if (afterSeq !== null) rows = rows.filter((message) => message.seq > Number(afterSeq));
      if (beforeSeq !== null) rows = rows.filter((message) => message.seq < Number(beforeSeq));
      const page =
        afterSeq === null && rows.length > limit
          ? rows.slice(rows.length - limit)
          : rows.slice(0, limit);
      return respond(page, { hasMore: rows.length > limit });
    }),

    http.post<{ channelId: string }>(
      '*/api/channels/:channelId/messages',
      async ({ params, request }) => {
        const channelId = params.channelId;
        if (!channels.has(channelId)) return channelNotFound();
        const parsed = CreateMessageBody.safeParse(await request.json());
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }

        const key = parsed.data.clientMsgId;
        const existing = allMessages().find(
          (message) => message.authorId === currentUser.id && message.clientMsgId === key,
        );
        if (existing) {
          if (existing.channelId !== channelId) {
            return HttpResponse.json(
              {
                statusCode: 409,
                code: 'message.client_msg_id_reused',
                message: 'clientMsgId was already used for another message',
                error: 'Conflict',
              },
              { status: 409 },
            );
          }
          return HttpResponse.json(toMessageResponse(existing), { status: 201 });
        }

        const list = messagesByChannel.get(channelId) ?? [];
        const message: MockMessage = {
          id: uuidv7(),
          seq: (list.at(-1)?.seq ?? 0) + 1,
          channelId,
          authorId: currentUser.id,
          clientMsgId: key,
          body: parsed.data.body,
          createdAt: new Date().toISOString(),
          version: 1,
          editedAt: null,
          deletedAt: null,
          deletedByModerator: false,
        };
        messagesByChannel.set(channelId, [...list, message]);
        saveMessages();
        // The sender's own message is never unread to them, but it does not jump over foreign
        // unread positions allocated before it (UL-787).
        markMockOwnMessage(readState, channelId, message.seq);
        return HttpResponse.json(toMessageResponse(message), { status: 201 });
      },
    ),

    // Personal saves (UL-250), in memory: a reload forgets them, like the read pointers.
    http.get<{ channelId: string }>('*/api/channels/:channelId/saved-messages', ({ params }) => {
      const channel = channels.get(params.channelId);
      if (!channel || !canReadMockChannel(channel)) return channelNotFound();
      const messageIds = [...saved]
        .filter(([, entry]) => entry.channelId === params.channelId)
        .map(([messageId]) => messageId);
      return HttpResponse.json({ messageIds });
    }),

    http.put<{ channelId: string; messageId: string }>(
      '*/api/channels/:channelId/messages/:messageId/saved',
      ({ params }) => {
        const channel = channels.get(params.channelId);
        if (!channel || !canReadMockChannel(channel)) return channelNotFound();
        const message = messagesByChannel
          .get(params.channelId)
          ?.find((candidate) => candidate.id === params.messageId);
        if (message?.deletedAt !== null) return channelNotFound();
        if (!saved.has(message.id)) {
          saved.set(message.id, { channelId: params.channelId, savedAt: new Date().toISOString() });
        }
        return new HttpResponse(null, { status: 204 });
      },
    ),

    http.delete<{ channelId: string; messageId: string }>(
      '*/api/channels/:channelId/messages/:messageId/saved',
      ({ params }) => {
        const channel = channels.get(params.channelId);
        if (!channel || !canReadMockChannel(channel)) return channelNotFound();
        saved.delete(params.messageId);
        return new HttpResponse(null, { status: 204 });
      },
    ),

    http.get<{ slug: string }>('*/api/workspaces/:slug/saved-messages', ({ params }) => {
      const items = [...saved]
        .flatMap(([messageId, entry]) => {
          const channel = channels.get(entry.channelId);
          if (channel?.workspaceSlug !== params.slug || !canReadMockChannel(channel)) {
            return [];
          }
          const message = messagesByChannel
            .get(entry.channelId)
            ?.find((candidate) => candidate.id === messageId);
          if (!message) return [];
          const direct = channel.type === 'DM' || channel.type === 'GROUP';
          return [
            {
              savedAt: entry.savedAt,
              message: toMessageResponse(message),
              channel: {
                id: channel.id,
                type: channel.type,
                name: direct ? null : channel.name,
                projectKey: direct ? null : channel.projectKey,
              },
            },
          ];
        })
        .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
      return HttpResponse.json({ items, nextCursor: null });
    }),

    http.post<{ channelId: string }>(
      '*/api/channels/:channelId/read',
      async ({ params, request }) => {
        const parsedParams = MarkChannelReadParams.safeParse(params);
        if (!parsedParams.success) return validationFailed(parsedParams.error.issues);
        const { channelId } = parsedParams.data;
        const channel = channels.get(channelId);
        if (!channel || !canReadMockChannel(channel)) return channelNotFound();
        const parsed = MarkChannelReadRequestSchema.safeParse(await request.json());
        if (!parsed.success) return validationFailed(parsed.error.issues);
        markMockRead(readState, channelId, Number(parsed.data.seq));
        return HttpResponse.json({ channelId, ...mockUnread(readState, channelId) });
      },
    ),

    http.patch<{ channelId: string; messageId: string }>(
      '*/api/channels/:channelId/messages/:messageId',
      async ({ params, request }) => {
        const parsedParams = ChannelMessageParams.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { channelId, messageId } = parsedParams.data;
        const parsed = UpdateMessageBody.safeParse(await request.json());
        if (!parsed.success) {
          return validationFailed(parsed.error.issues);
        }

        const channel = channels.get(channelId);
        if (!channel) return channelNotFound();
        if (channel.archivedAt !== null) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'message.edit_forbidden',
              message: 'Message editing forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        const list = messagesByChannel.get(channelId) ?? [];
        const message = list.find((item) => item.id === messageId);
        if (message?.deletedAt !== null) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'message.not_found',
              message: 'Message not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        if (message.authorId !== currentUser.id) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'message.edit_forbidden',
              message: 'Message editing forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        if (message.version !== parsed.data.version) {
          return HttpResponse.json(
            {
              statusCode: 409,
              code: 'message.version_conflict',
              message: 'The message has been edited by someone else',
              error: 'Conflict',
            },
            { status: 409 },
          );
        }

        const updated: MockMessage = {
          ...message,
          body: parsed.data.body,
          version: message.version + 1,
          editedAt: new Date().toISOString(),
        };
        const next = list.map((item) => (item.id === message.id ? updated : item));
        messagesByChannel.set(channelId, next);
        saveMessages();
        return HttpResponse.json(toMessageResponse(updated));
      },
    ),

    http.delete<{ channelId: string; messageId: string }>(
      '*/api/channels/:channelId/messages/:messageId',
      ({ params, request }) => {
        const parsedParams = ChannelMessageParams.safeParse(params);
        if (!parsedParams.success) {
          return validationFailed(parsedParams.error.issues);
        }
        const { channelId, messageId } = parsedParams.data;

        const channel = channels.get(channelId);
        // A channel the user cannot read is "not found", also for a workspace admin.
        if (!channel || !canReadMockChannel(channel)) return channelNotFound();
        if (channel.archivedAt !== null) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'message.delete_forbidden',
              message: 'Message deletion forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        const list = messagesByChannel.get(channelId) ?? [];
        const message = list.find((item) => item.id === messageId);
        if (!message) {
          return HttpResponse.json(
            {
              statusCode: 404,
              code: 'message.not_found',
              message: 'Message not found',
              error: 'Not Found',
            },
            { status: 404 },
          );
        }
        // Like the api (UL-478): whoever manages the channel (channel admin, or for PUBLIC a
        // workspace admin, the mock user unless signed in as the member) may delete anyone's
        // message; in a DM or group a workspace admin; everyone else only their own.
        const byModerator = message.authorId !== currentUser.id;
        const canModerate =
          channel.type === 'DM' || channel.type === 'GROUP'
            ? !isMember(request)
            : canManageMockChannel(channel, rosters.get(channel.id), request);
        if (byModerator && !canModerate) {
          return HttpResponse.json(
            {
              statusCode: 403,
              code: 'message.delete_forbidden',
              message: 'Message deletion forbidden',
              error: 'Forbidden',
            },
            { status: 403 },
          );
        }
        if (message.deletedAt !== null) {
          return HttpResponse.json(toMessageResponse(message));
        }

        // Like the api: the tombstone is a newer version, and it carries no edited mark.
        const deleted: MockMessage = {
          ...message,
          body: '',
          version: message.version + 1,
          editedAt: null,
          deletedAt: new Date().toISOString(),
          deletedByModerator: byModerator,
        };
        const next = list.map((item) => (item.id === message.id ? deleted : item));
        messagesByChannel.set(channelId, next);
        saveMessages();
        // Like the api (UL-248): a deleted message loses its pin.
        const pins = pinsByChannel.get(channelId);
        if (pins?.some((item) => item.messageId === message.id)) {
          pinsByChannel.set(
            channelId,
            pins.filter((item) => item.messageId !== message.id),
          );
          savePins();
        }
        return HttpResponse.json(toMessageResponse(deleted));
      },
    ),

    ...(['put', 'delete'] as const).map((method) =>
      http[method]<{ channelId: string; messageId: string; emoji: string }>(
        '*/api/channels/:channelId/messages/:messageId/reactions/:emoji',
        ({ params }) => {
          const parsedParams = MessageReactionParams.safeParse(params);
          if (!parsedParams.success) {
            return validationFailed(parsedParams.error.issues);
          }
          const { channelId, messageId, emoji } = parsedParams.data;
          const channel = channels.get(channelId);
          if (!channel || !canReadMockChannel(channel)) return channelNotFound();
          // A PRIVATE channel is read by its members only, as the server's ACL says. A channel with
          // no roster yet has only its creator, the current user.
          const roster = rosters.get(channelId);
          if (
            channel.type === 'PRIVATE' &&
            roster !== undefined &&
            !roster.some(({ userId }) => userId === currentUser.id)
          ) {
            return channelNotFound();
          }
          const message = (messagesByChannel.get(channelId) ?? []).find(
            (item) => item.id === messageId,
          );
          if (message?.deletedAt !== null) {
            return HttpResponse.json(
              {
                statusCode: 404,
                code: 'message.not_found',
                message: 'Message not found',
                error: 'Not Found',
              },
              { status: 404 },
            );
          }
          if (channel.archivedAt !== null) {
            return HttpResponse.json(
              {
                statusCode: 403,
                code: 'message.react_forbidden',
                message: 'Reacting to messages in this channel is forbidden',
                error: 'Forbidden',
              },
              { status: 403 },
            );
          }
          const byEmoji = mockReactions.get(messageId) ?? new Map<string, Set<string>>();
          mockReactions.set(messageId, byEmoji);
          const users = byEmoji.get(emoji) ?? new Set<string>();
          if (method === 'put') users.add(currentUser.id);
          else users.delete(currentUser.id);
          if (users.size > 0) byEmoji.set(emoji, users);
          else byEmoji.delete(emoji);
          return HttpResponse.json({ messageId: message.id, reactions: reactionChips(messageId) });
        },
      ),
    ),
  ];
}

/**
 * Auth sessions live here until UL-157 lands the real contracts and the OpenAPI schema gains
 * GET/DELETE /api/auth/sessions — then Orval regenerates the handlers and this block goes.
 * The screen is UL-223; the record is the draft `AuthSession` contract, which mirrors the
 * Session table of UL-141 (browser and OS from User-Agent, created at, last used at).
 */
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

/** GET /api/auth/sessions + DELETE one/all-but-current over an in-memory list. */
function createAuthSessionHandlers() {
  const now = Date.now();
  const sessions: AuthSession[] = [
    {
      id: '019a8f00-0000-7000-8000-0000000000c1',
      browser: 'Chrome 130',
      os: 'Windows 11',
      signedInAt: iso(now - 2 * DAY_MS),
      lastActiveAt: iso(now - 2 * MINUTE_MS),
      isCurrent: true,
    },
    {
      id: '019a8f00-0000-7000-8000-0000000000c2',
      browser: 'Safari 18',
      os: 'iOS 18',
      signedInAt: iso(now - 5 * DAY_MS),
      lastActiveAt: iso(now - 3 * HOUR_MS),
      isCurrent: false,
    },
    {
      id: '019a8f00-0000-7000-8000-0000000000c3',
      browser: 'Firefox 132',
      os: 'Ubuntu 24.04',
      signedInAt: iso(now - 20 * DAY_MS),
      lastActiveAt: iso(now - 6 * DAY_MS),
      isCurrent: false,
    },
  ];

  return [
    http.get('*/api/auth/sessions', () =>
      HttpResponse.json(
        [...sessions].sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt)),
      ),
    ),
    http.delete('*/api/auth/sessions/:sessionId', ({ params }) => {
      const index = sessions.findIndex((session) => session.id === params.sessionId);
      const session = sessions[index];
      if (session === undefined) {
        return HttpResponse.json(
          {
            statusCode: 404,
            code: 'resource.not_found',
            message: 'Session not found',
            error: 'Not Found',
          },
          { status: 404 },
        );
      }
      if (session.isCurrent) {
        // The API contract: one's own session ends through sign-out, never through the list.
        return HttpResponse.json(
          {
            statusCode: 400,
            code: 'request.invalid',
            message: 'The current session can only be ended by signing out',
          },
          { status: 400 },
        );
      }
      sessions.splice(index, 1);
      return new HttpResponse(null, { status: 204 });
    }),
    http.delete('*/api/auth/sessions', () => {
      for (let index = sessions.length - 1; index >= 0; index -= 1) {
        if (!sessions[index]?.isCurrent) sessions.splice(index, 1);
      }
      return new HttpResponse(null, { status: 204 });
    }),
  ];
}

/**
 * Scheduled messages (UL-201), kept in memory: schedule, list (soonest first), edit or move, send
 * now (the mock answers with the message but leaves the feed alone) and delete.
 */
function createScheduledMessageHandlers() {
  const scheduled = new Map<string, ScheduledMessageResponse>();
  const notFound = () =>
    HttpResponse.json(
      {
        statusCode: 404,
        code: 'scheduled_message.not_found',
        message: 'Scheduled message not found',
        error: 'Not Found',
      },
      { status: 404 },
    );
  return [
    http.get('*/api/scheduled-messages', ({ request }) => {
      const channelId = new URL(request.url).searchParams.get('channelId');
      const scheduledMessages = [...scheduled.values()]
        .filter((item) => channelId === null || item.channelId === channelId)
        .sort((a, b) => a.sendAt.localeCompare(b.sendAt));
      return HttpResponse.json({ scheduledMessages });
    }),
    http.post<{ channelId: string }>(
      '*/api/channels/:channelId/scheduled-messages',
      async ({ params, request }) => {
        const parsed = CreateScheduledMessageBody.safeParse(await request.json());
        if (!parsed.success) return validationFailed(parsed.error.issues);
        const item: ScheduledMessageResponse = {
          id: uuidv7(),
          channelId: params.channelId,
          clientMsgId: parsed.data.clientMsgId,
          body: parsed.data.body,
          sendAt: new Date(parsed.data.sendAt).toISOString(),
          status: 'pending',
          failureCode: null,
          createdAt: new Date().toISOString(),
        };
        scheduled.set(item.id, item);
        return HttpResponse.json(item, { status: 201 });
      },
    ),
    http.patch<{ id: string }>('*/api/scheduled-messages/:id', async ({ params, request }) => {
      const item = scheduled.get(params.id);
      if (!item) return notFound();
      const parsed = UpdateScheduledMessageBody.safeParse(await request.json());
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const next: ScheduledMessageResponse = {
        ...item,
        ...(parsed.data.body === undefined ? {} : { body: parsed.data.body }),
        ...(parsed.data.sendAt === undefined
          ? {}
          : {
              sendAt: new Date(parsed.data.sendAt).toISOString(),
              status: 'pending',
              failureCode: null,
            }),
      };
      scheduled.set(item.id, next);
      return HttpResponse.json(next);
    }),
    http.post<{ id: string }>('*/api/scheduled-messages/:id/send', ({ params }) => {
      const item = scheduled.get(params.id);
      if (!item) return notFound();
      scheduled.delete(item.id);
      return HttpResponse.json(
        {
          id: uuidv7(),
          seq: '1',
          channelId: item.channelId,
          authorId: currentUser.id,
          clientMsgId: item.clientMsgId,
          body: item.body,
          createdAt: new Date().toISOString(),
          version: 1,
          editedAt: null,
          deletedAt: null,
          deletedByModerator: false,
        },
        { status: 201 },
      );
    }),
    http.delete<{ id: string }>('*/api/scheduled-messages/:id', ({ params }) => {
      if (!scheduled.delete(params.id)) return notFound();
      return new HttpResponse(null, { status: 204 });
    }),
  ];
}

/**
 * The default mock of every REST operation: Vitest, Storybook and the dev app (with
 * NEXT_PUBLIC_API_MOCKING=true) all start from this set. Responses that screens show by default
 * are fixed here; the rest come from the generated faker factories.
 */
export interface CreateApiHandlersOptions {
  /**
   * Admin mock state for the whole handler set (UL-546): a dev run or a story can start as a
   * platform admin (`role: 'platform_admin'`) instead of re-entering the default set's 404s.
   */
  admin?: MockAdminOptions;
}

export function createApiHandlers(options: CreateApiHandlersOptions = {}) {
  // A copy per handler set (like the workspace list): a PATCH in one test or story must not
  // rename the user for every set created after it.
  const user = { ...currentUser };
  const workspaces = loadMap<MockWorkspace>(WORKSPACES_KEY);
  const projects = loadMap<MockProject>(PROJECTS_KEY);
  const channels = new Map(
    [...loadMap<MockChannel>(CHANNELS_KEY)].map(([id, channel]) => [
      id,
      channel.archivedAt === undefined ? { ...channel, archivedAt: null } : channel,
    ]),
  );
  // One roster map for the channel details (`canManageChannel`) and the roster handlers.
  const channelRosters = loadMap<MockChannelMember[]>(CHANNEL_ROSTERS_KEY);
  const readState: MockReadState = {
    pointers: new Map(),
    lastSeq: () => 0,
    foreignAfter: () => 0,
    hasForeignBetween: () => false,
  };
  return [
    getAuthLoginMockHandler({ accessToken: 'msw-access-token' }),
    http.post('*/api/auth/refresh', () =>
      HttpResponse.json({ accessToken: 'msw-refreshed-token' }),
    ),
    http.post('*/api/auth/logout', () => HttpResponse.json({})),
    getAuthMeMockHandler(() => user),
    getAuthRegisterMockHandler({
      id: currentUser.id,
      name: currentUser.name,
      email: currentUser.email,
    }),
    getHealthLiveMockHandler({
      status: 'ok',
      info: {},
      error: {},
      details: {},
      instanceId: 'msw-demo',
    }),
    getHealthReadyMockHandler(),
    ...createWorkspaceHandlers(workspaces),
    ...createProjectHandlers(workspaces, projects),
    ...createTaskHandlers(workspaces, projects, user),
    ...createTaskLinkHandlers(user),
    ...createChannelHandlers(workspaces, projects, channels, channelRosters, readState),
    ...createChannelMemberHandlers(workspaces, channels, channelRosters),
    ...createMessageHandlers(channels, channelRosters, readState),
    ...createScheduledMessageHandlers(),
    ...createMemberHandlers(workspaces),
    ...createAuthSessionHandlers(),
    ...createEmailVerificationHandlers(),
    ...createEmailLinkHandlers(),
    ...createUserHandlers(user, channels),
    // The default caller is no platform admin: /api/admin/* answers 404 like the api (UL-546).
    ...createAdminHandlers(options.admin ?? {}),
  ];
}

/**
 * Messages linked to a task (UL-287), in memory. The message is looked up in the persisted mock
 * feed at link time; an unknown id is the api's undistinguishable 403. The mock has one reader
 * who reads every channel, so the list needs no channel filter.
 */
function createTaskLinkHandlers(user: { id: string; name: string }) {
  const links = new Map<string, TaskLinkedMessage[]>();
  const linksPath = '*/api/workspaces/:slug/projects/:key/tasks/:taskKey/linked-messages';
  interface Params {
    slug: string;
    key: string;
    taskKey: string;
    messageId: string;
  }
  const linkKey = ({ slug, key, taskKey }: Omit<Params, 'messageId'>) =>
    `${slug}/${key}/${taskKey}`;
  return [
    // No decision is linked to a task in the mock (UL-380).
    http.get('*/api/workspaces/:slug/projects/:key/tasks/:taskKey/decisions', () =>
      HttpResponse.json([]),
    ),
    // No repository is connected in the mock (UL-333).
    http.get('*/api/workspaces/:slug/projects/:key/tasks/:taskKey/pull-requests', () =>
      HttpResponse.json({ pullRequests: [] }),
    ),
    http.get<Omit<Params, 'messageId'>>(linksPath, ({ params }) =>
      HttpResponse.json(links.get(linkKey(params)) ?? []),
    ),
    http.put<Params>(`${linksPath}/:messageId`, ({ params }) => {
      const list = links.get(linkKey(params)) ?? [];
      const existing = list.find((link) => link.messageId === params.messageId);
      if (existing) return HttpResponse.json(existing);
      const message = [...loadMap<MockMessage[]>(MESSAGES_KEY).values()]
        .flat()
        .find((item) => item.id === params.messageId && item.deletedAt == null);
      if (!message) {
        return HttpResponse.json(
          {
            statusCode: 403,
            code: 'task.link_message_forbidden',
            message: 'Linking this message to the task is forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        );
      }
      const link: TaskLinkedMessage = {
        messageId: message.id,
        channelId: message.channelId,
        authorName: message.authorId === user.id ? user.name : 'Teammate',
        preview: Array.from(message.body).slice(0, 200).join(''),
        deleted: false,
        linkedAt: new Date().toISOString(),
      };
      links.set(linkKey(params), [...list, link]);
      return HttpResponse.json(link);
    }),
    http.delete<Params>(`${linksPath}/:messageId`, ({ params }) => {
      const list = links.get(linkKey(params)) ?? [];
      links.set(
        linkKey(params),
        list.filter((link) => link.messageId !== params.messageId),
      );
      return new HttpResponse(null, { status: 204 });
    }),
  ];
}

/** The code that signs in by email in the mocks; any other well-formed code is wrong. */
export const MOCK_EMAIL_LINK_CODE = '123456';

/**
 * Passwordless sign-in (UL-458) over in-memory state. The request answers the api's 202 for any
 * address and issues that address a fresh `MOCK_EMAIL_LINK_CODE`. Verify accepts any well-formed
 * token once (a second use is the api's single 400) and the code once per letter.
 */
function createEmailLinkHandlers() {
  const spent = new Set<string>();
  // The return address of each address's last letter, as the api keeps it with the link. A
  // token carries no address, so it gets the most recently requested one.
  const nextByEmail = new Map<string, string>();
  let lastEmail: string | undefined;
  return [
    http.post('*/api/auth/email-link', async ({ request }) => {
      const parsed = EmailLinkRequestSchema.safeParse(await request.json(), { reportInput: true });
      if (!parsed.success) return validationFailed(parsed.error.issues);
      // A new letter: its code works again.
      const email = parsed.data.email.toLowerCase();
      spent.delete(`code:${email}`);
      if (parsed.data.next) nextByEmail.set(email, parsed.data.next);
      else nextByEmail.delete(email);
      lastEmail = email;
      return HttpResponse.json({ expiresInMinutes: EMAIL_LINK_TTL_MINUTES }, { status: 202 });
    }),
    http.post('*/api/auth/email-link/verify', async ({ request }) => {
      const parsed = EmailLinkVerifyRequestSchema.safeParse(await request.json(), {
        reportInput: true,
      });
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const key =
        'token' in parsed.data ? parsed.data.token : `code:${parsed.data.email.toLowerCase()}`;
      const valid = 'token' in parsed.data || parsed.data.code === MOCK_EMAIL_LINK_CODE;
      if (!valid || spent.has(key)) {
        return HttpResponse.json(
          {
            statusCode: 400,
            code: 'auth.email_link_invalid',
            message: 'This sign-in link or code is invalid or has expired',
            error: 'Bad Request',
          },
          { status: 400 },
        );
      }
      spent.add(key);
      const email = 'token' in parsed.data ? lastEmail : parsed.data.email.toLowerCase();
      const next = email === undefined ? undefined : nextByEmail.get(email);
      return HttpResponse.json({ accessToken: 'msw-access-token', ...(next ? { next } : {}) });
    }),
  ];
}

/**
 * PATCH /api/users/me stays hand-written because the mock must be stateful (the generated
 * handler answers faker data and the header would never show the saved name). The body is
 * checked against the same contract schema the real API applies.
 */
function createUserHandlers(user: typeof currentUser, channels: ReadonlyMap<string, MockChannel>) {
  // "Do not disturb" (UL-351): off until a story or test switches it on.
  let dndUntil: Date | null = null;
  let workHours: WorkHours | null = null;
  // Channel notification levels (UL-348): "all" until a story or test chooses another. A
  // channel without a level of its own follows its project, like in the api.
  const notificationLevels = new Map<string, NotificationLevel>();
  // Levels of projects (UL-349), by `slug/key`.
  const projectLevels = new Map<string, NotificationLevel>();
  const levelResponse = (level: NotificationLevel | undefined, source: 'CHANNEL' | 'PROJECT') =>
    level ? { level, source } : { level: 'ALL', source: 'DEFAULT' };
  const dndStatus = () =>
    HttpResponse.json({
      until: dndUntil && dndUntil.getTime() > Date.now() ? dndUntil.toISOString() : null,
    });
  return [
    http.get('*/api/users/me/dnd', dndStatus),
    // The bell badge (UL-342): nothing unread until a story or test answers otherwise.
    http.get('*/api/notifications/unread-count', () => HttpResponse.json({ unreadCount: 0 })),
    http.get<{ channelId: string }>(
      '*/api/channels/:channelId/notification-level',
      ({ params }) => {
        const own = notificationLevels.get(params.channelId);
        if (own) return HttpResponse.json(levelResponse(own, 'CHANNEL'));
        const channel = channels.get(params.channelId);
        const inherited = channel?.projectKey
          ? projectLevels.get(`${channel.workspaceSlug}/${channel.projectKey}`)
          : undefined;
        return HttpResponse.json(levelResponse(inherited, 'PROJECT'));
      },
    ),
    http.put<{ channelId: string }>(
      '*/api/channels/:channelId/notification-level',
      async ({ params, request }) => {
        const parsed = SetNotificationLevelRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) return validationFailed(parsed.error.issues);
        notificationLevels.set(params.channelId, parsed.data.level);
        return HttpResponse.json(levelResponse(parsed.data.level, 'CHANNEL'));
      },
    ),
    http.delete<{ channelId: string }>(
      '*/api/channels/:channelId/notification-level',
      ({ params }) => {
        notificationLevels.delete(params.channelId);
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.get<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/notification-level',
      ({ params }) =>
        HttpResponse.json(
          levelResponse(projectLevels.get(`${params.slug}/${params.key}`), 'PROJECT'),
        ),
    ),
    http.put<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/notification-level',
      async ({ params, request }) => {
        const parsed = SetNotificationLevelRequestSchema.safeParse(await request.json(), {
          reportInput: true,
        });
        if (!parsed.success) return validationFailed(parsed.error.issues);
        projectLevels.set(`${params.slug}/${params.key}`, parsed.data.level);
        return HttpResponse.json(levelResponse(parsed.data.level, 'PROJECT'));
      },
    ),
    http.delete<{ slug: string; key: string }>(
      '*/api/workspaces/:slug/projects/:key/notification-level',
      ({ params }) => {
        projectLevels.delete(`${params.slug}/${params.key}`);
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.put('*/api/users/me/dnd', async ({ request }) => {
      const parsed = SetDndRequestSchema.safeParse(await request.json(), { reportInput: true });
      if (!parsed.success) return validationFailed(parsed.error.issues);
      const now = new Date();
      if (parsed.data.preset === 'until') dndUntil = new Date(parsed.data.until ?? '');
      else if (parsed.data.preset === 'hour') dndUntil = new Date(now.getTime() + 60 * 60 * 1000);
      else {
        // The api's rule: the nearest DND_MORNING_HOUR:00 of the user's zone after now.
        const morning = new TZDate(now.getTime(), user.tz);
        morning.setHours(DND_MORNING_HOUR, 0, 0, 0);
        if (morning.getTime() <= now.getTime()) morning.setDate(morning.getDate() + 1);
        dndUntil = new Date(morning.getTime());
      }
      return dndStatus();
    }),
    // Working hours (UL-352): not set until a story or test saves them.
    http.get('*/api/users/me/work-hours', () => HttpResponse.json({ workHours })),
    http.put('*/api/users/me/work-hours', async ({ request }) => {
      const parsed = WorkHoursRequestSchema.safeParse(await request.json(), { reportInput: true });
      if (!parsed.success) return validationFailed(parsed.error.issues);
      workHours = parsed.data.workHours
        ? { ...parsed.data.workHours, days: [...parsed.data.workHours.days].sort((a, b) => a - b) }
        : null;
      return HttpResponse.json({ workHours });
    }),
    http.delete('*/api/users/me/dnd', () => {
      dndUntil = null;
      return dndStatus();
    }),
    http.patch('*/api/users/me', async ({ request }) => {
      const parsed = UpdateMeRequestSchema.safeParse(await request.json(), { reportInput: true });
      if (!parsed.success) {
        return validationFailed(parsed.error.issues);
      }
      user.name = parsed.data.name ?? user.name;
      user.tz = parsed.data.tz ?? user.tz;
      user.locale = parsed.data.locale ?? user.locale;
      return HttpResponse.json(user);
    }),
  ];
}
