import { headers } from 'next/headers';
import { RegisterPage } from '@/_pages/auth/register';
import { getSignInProviders } from '@/shared/config';
import { getRequestOrigin } from '@/shared/lib';

export default async function Page({ searchParams }: PageProps<'/register'>) {
  const { next } = await searchParams;
  return (
    <RegisterPage
      next={typeof next === 'string' ? next : undefined}
      providers={await getSignInProviders(getRequestOrigin(await headers()))}
    />
  );
}
