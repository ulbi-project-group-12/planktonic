import { CreateChannelForm } from './create-channel-form';

interface ChannelCreatePageProps {
  params: Promise<{ workspaceSlug: string; projectKey: string }>;
}

/**
 * Create-channel page (UL-178): a centred 520px card column, like the create-project page.
 * The slugs are already validated by the workspace and project layouts.
 */
export async function ChannelCreatePage({ params }: ChannelCreatePageProps) {
  const { workspaceSlug, projectKey } = await params;

  return (
    <main className="flex min-h-[calc(100svh-4rem)] w-full flex-col items-center justify-center bg-app p-4">
      <div className="flex w-[520px] max-w-full flex-col gap-6 rounded-2xl border border-line bg-surface p-8">
        <CreateChannelForm workspaceSlug={workspaceSlug} projectKey={projectKey} />
      </div>
    </main>
  );
}
