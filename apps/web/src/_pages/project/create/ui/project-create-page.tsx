import { CreateProjectForm } from './create-project-form';

interface ProjectCreatePageProps {
  params: Promise<{ workspaceSlug: string }>;
}

/**
 * Create-project page (mockup screen.proj.create): a centred 520px card column.
 * The workspace slug is already validated by the workspace layout (WorkspaceSlug + access).
 */
export async function ProjectCreatePage({ params }: ProjectCreatePageProps) {
  const { workspaceSlug } = await params;

  return (
    <main className="flex min-h-[calc(100svh-4rem)] w-full flex-col items-center justify-center bg-app p-4">
      <div className="flex w-[520px] max-w-full flex-col gap-6 rounded-2xl border border-line bg-surface p-8">
        <CreateProjectForm workspaceSlug={workspaceSlug} />
      </div>
    </main>
  );
}
