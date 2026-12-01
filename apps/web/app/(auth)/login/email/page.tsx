import { EmailLinkPage } from '@/_pages/auth/email-link';

export default async function Page({ searchParams }: PageProps<'/login/email'>) {
  const { next } = await searchParams;
  return <EmailLinkPage next={typeof next === 'string' ? next : undefined} />;
}
