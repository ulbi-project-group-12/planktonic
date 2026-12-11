export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  tz: string;
  /** 'en' | 'ru' (users_locale_check); null before the first sign-in after UL-451. */
  locale: string | null;
  /** UL-158: false until the address is confirmed; the guard refuses the app routes meanwhile. */
  emailVerified: boolean;
}

export interface AuthRequest {
  headers: { authorization?: string; 'user-agent'?: string };
  method?: string;
  originalUrl?: string;
  user?: AuthenticatedUser;
  sessionId?: string;
  /** Express: the matched route template, the global prefix included. */
  route?: { path?: unknown };
  params?: Record<string, string>;
  id?: unknown;
  ip?: string;
}
