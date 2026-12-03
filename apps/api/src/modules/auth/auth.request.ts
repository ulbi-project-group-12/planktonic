export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  tz: string;
  /** 'en' | 'ru' (users_locale_check); null before the first sign-in after UL-451. */
  locale: string | null;
}

export interface AuthRequest {
  headers: { authorization?: string };
  user?: AuthenticatedUser;
  sessionId?: string;
}
