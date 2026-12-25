import { headers } from 'next/headers';
import { LoginPage } from '@/_pages/auth/login';
import { getSignInProviders } from '@/shared/config';
import { getRequestOrigin } from '@/shared/lib';

export default async function Page({ searchParams }: PageProps<'/login'>) {
  const { next } = await searchParams;
  return (
    <LoginPage
      next={typeof next === 'string' ? next : undefined}
      providers={await getSignInProviders(getRequestOrigin(await headers()))}
    />
  );
}
