import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import type { MyTask } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { MyTasksSection } from './my-tasks-section';

const SLUG = 'team';

function task(key: string, title: string, projectName: string): MyTask {
  const [projectKey, number] = key.split('-') as [string, string];
  return {
    id: `00000000-0000-7000-8000-00000000${number.padStart(4, '0')}`,
    key,
    number: Number(number),
    title,
    status: 'TODO',
    column: { id: '00000000-0000-7000-8000-0000000000c1', name: 'To do', category: 'TODO' },
    priority: 'HIGH',
    dueAt: null,
    project: { key: projectKey, name: projectName },
  };
}

function serve(tasks: MyTask[]) {
  server.use(http.get(`*/api/workspaces/${SLUG}/my-tasks`, () => HttpResponse.json(tasks)));
}

describe('MyTasksSection (UL-310)', () => {
  it('groups the tasks by project and links each key into the task card', async () => {
    serve([
      task('API-1', 'Api task', 'API project'),
      task('WEB-1', 'Web task', 'Website'),
      task('WEB-2', 'Second web task', 'Website'),
    ]);
    renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);

    expect(await screen.findByText('API project')).toBeInTheDocument();
    expect(screen.getByText('Website')).toBeInTheDocument();
    expect(screen.getByText('Api task')).toBeInTheDocument();
    expect(screen.getByText('Web task')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'WEB-2' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/WEB/tasks/WEB-2`,
    );
  });

  it('says so when nothing is assigned', async () => {
    serve([]);
    renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);
    expect(await screen.findByText(/No open tasks assigned to you/)).toBeInTheDocument();
  });

  it('offers a retry when the list fails to load', async () => {
    server.use(http.get(`*/api/workspaces/${SLUG}/my-tasks`, () => HttpResponse.error()));
    renderWithApi(<MyTasksSection workspaceSlug={SLUG} />);
    expect(await screen.findByText('Couldn’t load your tasks.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
