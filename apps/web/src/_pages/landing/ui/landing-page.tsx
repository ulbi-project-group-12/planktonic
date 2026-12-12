import { type LandingLinks, SAME_HOST_LINKS } from '../model/links';
import { CtaSection } from './cta-section';
import { FeaturesSection } from './features-section';
import { HeroSection } from './hero-section';
import { LandingFooter } from './landing-footer';
import { LandingHeader } from './landing-header';
import { LandingSystemTheme } from './landing-system-theme';
import { StepsSection } from './steps-section';

/**
 * The landing at the domain root (UL-153), in the request's language (UL-449: English or
 * Russian, from the `landing` catalog). Everything renders on the server; the client islands
 * are the language switch, the system theme (UL-584) and the entry links. Next to the app, the
 * sign-up button decides between the app and the registration, since the session is invisible
 * to the server by design; on its own host the links lead to the app host (`LandingLinks`).
 */
export function LandingPage({ links = SAME_HOST_LINKS }: Readonly<{ links?: LandingLinks }>) {
  return (
    <div className="flex min-h-svh flex-col bg-app">
      <LandingSystemTheme />
      <LandingHeader links={links} />
      <main className="flex-1">
        <HeroSection links={links} />
        <StepsSection />
        <FeaturesSection />
        <CtaSection links={links} />
      </main>
      <LandingFooter links={links} />
    </div>
  );
}
