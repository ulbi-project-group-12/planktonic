import { http, HttpResponse } from 'msw';

/**
 * The details of any workspace, for a screen that only asks whether AI is offered there: the AI
 * entries stay away until the workspace says `true`.
 */
export const aiOfferedHandler = (aiEnabled = true) =>
  http.get<{ slug: string }>('*/api/workspaces/:slug', ({ params }) =>
    HttpResponse.json({
      id: '019a8f00-0000-7000-8000-000000000004',
      name: params.slug,
      slug: params.slug,
      role: 'MEMBER',
      canCreateProject: false,
      aiEnabled,
    }),
  );
