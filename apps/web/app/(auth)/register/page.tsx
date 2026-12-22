import { RegisterPage } from '@/_pages/auth/register';
import { readSignInProviders } from '@/shared/config';

export default async function Page({ searchParams }: PageProps<'/register'>) {
  const { next } = await searchParams;
  return (
    <RegisterPage
      next={typeof next === 'string' ? next : undefined}
      providers={readSignInProviders(process.env)}
    />
  );
}
