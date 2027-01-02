import { headers } from 'next/headers';
import { RegisterPage } from '@/_pages/auth/register';
import { getRegistrationMode, getSignInProviders } from '@/shared/config';
import { getRequestOrigin } from '@/shared/lib';

export default async function Page({ searchParams }: PageProps<'/register'>) {
  const { next } = await searchParams;
  const [providers, registration] = await Promise.all([
    getSignInProviders(getRequestOrigin(await headers())),
    getRegistrationMode(),
  ]);
  return (
    <RegisterPage
      next={typeof next === 'string' ? next : undefined}
      providers={providers}
      registration={registration}
    />
  );
}
