import { ProjectEditor } from './project-editor';

export async function ProjectEditPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}) {
  const { workspaceSlug, projectKey } = await params;
  return <ProjectEditor workspaceSlug={workspaceSlug} projectKey={projectKey} />;
}
