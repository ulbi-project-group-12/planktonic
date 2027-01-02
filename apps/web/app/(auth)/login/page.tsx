import { headers } from 'next/headers';
import { LoginPage } from '@/_pages/auth/login';
import { getRegistrationMode, getSignInProviders } from '@/shared/config';
import { getRequestOrigin } from '@/shared/lib';

export default async function Page({ searchParams }: PageProps<'/login'>) {
  const { next } = await searchParams;
  const [providers, registration] = await Promise.all([
    getSignInProviders(getRequestOrigin(await headers())),
    getRegistrationMode(),
  ]);
  return (
    <LoginPage
      next={typeof next === 'string' ? next : undefined}
      providers={providers}
      registration={registration}
    />
  );
}
