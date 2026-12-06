import { GithubLandingPage } from '@/_pages/auth/github';

export default async function Page({ searchParams }: PageProps<'/login/github'>) {
  // Set only by the api's early failures (GitHub sign-in unavailable or rate-limited), so the
  // way back to the password form keeps an invitation; validated again by routes.login.
  const { next } = await searchParams;
  return <GithubLandingPage next={typeof next === 'string' ? next : undefined} />;
}
