import { routes } from '@/shared/config';

export interface LandingLinks {
  login: string;
  /** `null` while registration is closed (UL-962): nothing here offers it then. */
  register: string | null;
  privacy: string;
  /** The app lives on another host: its session is unknown here, so the links are plain. */
  external: boolean;
}

/** One host serves both the landing and the app: development, e2e, a single-host stack. */
export const SAME_HOST_LINKS = {
  login: routes.login(),
  register: routes.register(),
  privacy: routes.privacy(),
  external: false,
} satisfies LandingLinks;
